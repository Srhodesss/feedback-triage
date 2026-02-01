import type { Ai } from "@cloudflare/workers-types";

export interface Env {
	feedback_db: D1Database;
	ATTACHMENTS_BUCKET: R2Bucket;
	AI: Ai;
	INGEST_TOKEN: string;
  }
  
  /** === Validation config === */
  const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
  
  const ALLOWED_MIME_TYPES = new Set([
	// Images
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
	"image/svg+xml",
	// Documents
	"application/pdf",
	"text/plain",
	"text/csv",
	"application/json",
	// Video
	"video/mp4",
	"video/webm",
	"video/quicktime",
  ]);
  
  type Sentiment = "positive" | "neutral" | "negative" | "mixed";
  type Category =
	| "bug_report"
	| "feature_request"
	| "performance"
	| "ux_issue"
	| "documentation"
	| "other";
	type FeedbackSource = "web" | "discord" | "twitter" | "support" | "other";

	interface IngestPayload {
	  feedback_text: string;
	  source: FeedbackSource;
	  source_ref?: string;
	  reporter_name?: string;
	  reporter_email?: string;
	  auto_analyze?: boolean; // default true
	}
	
	async function createFeedbackInternal(env: Env, payload: IngestPayload) {
	  const now = Date.now();
	
	  const result = await env.feedback_db
		.prepare(
		  `INSERT INTO feedback (feedback_text, source, created_at, updated_at)
		   VALUES (?, ?, ?, ?)`
		)
		.bind(payload.feedback_text, payload.source, now, now)
		.run();
	
	  const feedbackId = Number(result.meta?.last_row_id ?? 0);
	
	  const shouldAnalyze = payload.auto_analyze !== false;
	  if (shouldAnalyze && feedbackId) {
		const ai = await analyzeFeedback(env, payload.feedback_text);
		if (ai) {
		  const analyzedAt = Date.now();
		  const modelUsed = "@cf/meta/llama-3.1-8b-instruct";
	
		  await env.feedback_db
			.prepare(
			  `INSERT INTO ai_analysis
			   (feedback_id, summary, sentiment, category, subcategory,
				suggested_priority, suggested_routing, confidence_score,
				model_used, analyzed_at)
			   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			   ON CONFLICT(feedback_id) DO UPDATE SET
				 summary=excluded.summary,
				 sentiment=excluded.sentiment,
				 category=excluded.category,
				 subcategory=excluded.subcategory,
				 suggested_priority=excluded.suggested_priority,
				 suggested_routing=excluded.suggested_routing,
				 confidence_score=excluded.confidence_score,
				 model_used=excluded.model_used,
				 analyzed_at=excluded.analyzed_at`
			)
			.bind(
			  feedbackId,
			  ai.summary,
			  ai.sentiment,
			  ai.category,
			  ai.subcategory || null,
			  ai.suggested_priority,
			  ai.suggested_routing || null,
			  ai.confidence_score,
			  modelUsed,
			  analyzedAt
			)
			.run();
	
		  await env.feedback_db
			.prepare("UPDATE feedback SET priority = ?, updated_at = ? WHERE id = ?")
			.bind(ai.suggested_priority, Date.now(), feedbackId)
			.run();
	
		  await env.feedback_db
			.prepare(
			  `INSERT INTO triage_log
			   (feedback_id, action_type, action_value, performed_by, performed_at)
			   VALUES (?, 'ai_analyzed', ?, 'system', ?)`
			)
			.bind(
			  feedbackId,
			  JSON.stringify({
				category: ai.category,
				sentiment: ai.sentiment,
				suggested_priority: ai.suggested_priority,
				confidence: ai.confidence_score,
			  }),
			  analyzedAt
			)
			.run();
		}
	  }
	
	  const feedback = await env.feedback_db
		.prepare("SELECT * FROM feedback WHERE id = ?")
		.bind(feedbackId)
		.first<any>();
	
	  const ai_analysis = await env.feedback_db
		.prepare("SELECT * FROM ai_analysis WHERE feedback_id = ?")
		.bind(feedbackId)
		.first<any>();
	
	  return { feedback, ai_analysis };
	}
	
  interface AIAnalysisResult {
	summary: string;
	sentiment: Sentiment;
	category: Category;
	subcategory: string;
	suggested_priority: number; // 1-5
	suggested_routing: string;
	confidence_score: number; // 0-1
  }
  
  function requireIngestAuth(request: Request, env: Env): Response | null {
	const token = request.headers.get("x-ingest-token");
	if (!token || token !== env.INGEST_TOKEN) {
	  return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	return null;
  }
  
  function sanitizeFilename(filename: string): string {
	return filename
	  .replace(/[^a-zA-Z0-9._-]/g, "_")
	  .replace(/\.{2,}/g, ".")
	  .replace(/_{2,}/g, "_")
	  .substring(0, 200);
  }
  
  function generateR2Key(feedbackId: number, filename: string): string {
	const uuid = crypto.randomUUID();
	const safe = sanitizeFilename(filename);
	return `feedback/${feedbackId}/${uuid}-${safe}`;
  }
  
  function isAllowedMimeType(mimeType: string): boolean {
	return ALLOWED_MIME_TYPES.has(mimeType);
  }
  
  function clamp(n: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, n));
  }
  
  /**
   * Best-effort extraction of response text from Workers AI output.
   * (Workers AI formats can vary; this keeps you resilient.)
   */
  function extractAIText(response: unknown): string {
	if (!response || typeof response !== "object") return "";
  
	const anyResp = response as any;
  
	if (typeof anyResp.response === "string") return anyResp.response;
  
	// Some models may return OpenAI-like shape
	const maybeChoices = anyResp.choices;
	if (Array.isArray(maybeChoices) && maybeChoices.length > 0) {
	  const msg = maybeChoices[0]?.message?.content;
	  if (typeof msg === "string") return msg;
	}
  
	// Some return "result" or "output_text"
	if (typeof anyResp.result === "string") return anyResp.result;
	if (typeof anyResp.output_text === "string") return anyResp.output_text;
  
	return "";
  }
  
  function cleanPotentialJSON(text: string): string {
	return text
	  .replace(/```json\s*/gi, "")
	  .replace(/```\s*/g, "")
	  .trim();
  }
  
  function safeParseJSON<T>(text: string): T | null {
	try {
	  return JSON.parse(text) as T;
	} catch {
	  return null;
	}
  }
  
  function isValidSentiment(x: any): x is Sentiment {
	return x === "positive" || x === "neutral" || x === "negative" || x === "mixed";
  }
  
  function isValidCategory(x: any): x is Category {
	return (
	  x === "bug_report" ||
	  x === "feature_request" ||
	  x === "performance" ||
	  x === "ux_issue" ||
	  x === "documentation" ||
	  x === "other"
	);
  }
  
  /**
   * Analyze feedback text using Workers AI.
   * Returns structured analysis or null on failure.
   */
  async function analyzeFeedback(env: Env, feedbackText: string): Promise<AIAnalysisResult | null> {
	if (!feedbackText || feedbackText.trim().length === 0) return null;
  
	// prevent huge prompts
	const maxChars = 2000;
	const truncated =
	  feedbackText.length > maxChars ? feedbackText.slice(0, maxChars) + "..." : feedbackText;
  
	const systemPrompt = `You are a product triage AI for a feedback management system.
  
  Analyze the feedback and return ONLY valid JSON with these exact fields:
  {
	"summary": "A concise 2-sentence summary of the core issue and impact",
	"sentiment": "positive|neutral|negative|mixed",
	"category": "bug_report|feature_request|performance|ux_issue|documentation|other",
	"subcategory": "Specific area like 'search', 'upload', 'authentication', 'mobile', etc.",
	"suggested_priority": 1-5 (1=critical, 2=high, 3=medium, 4=low, 5=backlog),
	"suggested_routing": "Team or area like 'mobile-team', 'backend-team', 'ux-design', etc.",
	"confidence_score": 0.0-1.0 (how confident are you in this analysis?)
  }
  
  Guidelines:
  - Bug reports with data loss/crashes → priority 1-2
  - Performance issues affecting many users → priority 2-3
  - Feature requests → priority 3-4
  - Nice-to-have improvements → priority 4-5
  - If feedback is vague, reduce confidence_score
  - sentiment "mixed" = both positive and negative aspects
  - Return ONLY the JSON object. No markdown.`;
  
	try {
		const resp = await env.AI.run("@cf/meta/llama-3.1-8b-instruct" as any, {
		messages: [
		  { role: "system", content: systemPrompt },
		  { role: "user", content: truncated },
		],
		max_tokens: 500,
		temperature: 0.3,
	  });
  
	  const rawText = extractAIText(resp);
	  if (!rawText) return null;
  
	  const cleaned = cleanPotentialJSON(rawText);
	  const parsed = safeParseJSON<AIAnalysisResult>(cleaned);
	  if (!parsed) return null;
  
	  // Validate + normalise
	  if (typeof parsed.summary !== "string" || parsed.summary.trim().length === 0) return null;
	  if (!isValidSentiment(parsed.sentiment)) return null;
	  if (!isValidCategory(parsed.category)) return null;
  
	  parsed.subcategory = typeof parsed.subcategory === "string" ? parsed.subcategory.slice(0, 100) : "";
	  parsed.suggested_routing =
		typeof parsed.suggested_routing === "string" ? parsed.suggested_routing.slice(0, 255) : "";
	  parsed.suggested_priority = clamp(Number(parsed.suggested_priority || 3), 1, 5);
	  parsed.confidence_score = clamp(Number(parsed.confidence_score || 0.6), 0, 1);
  
	  return parsed;
	} catch (err) {
	  console.error("AI analysis failed:", err);
	  return null;
	}
  }

  /**
   * Serves the enhanced React dashboard UI with source filtering, attachment viewing, and status management
   */
  function serveDashboardUI(apiBase: string): Response {
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Feedback Triage Dashboard</title>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
  <script src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/framer-motion@10/dist/framer-motion.js"></script>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; }
    #root { width: 100%; min-height: 100vh; }
  </style>
</head>
<body>
  <div id="root"></div>
  
  <script type="text/babel">
    const { useState, useEffect, useRef } = React;
    const { motion, AnimatePresence } = Motion;

    function FeedbackTriageDashboard() {
      const [feedbackData, setFeedbackData] = useState([]);
      const [loading, setLoading] = useState(true);
      const [selectedFeedback, setSelectedFeedback] = useState(null);
      const [filterSentiment, setFilterSentiment] = useState(null);
      const [filterCategory, setFilterCategory] = useState(null);
      const [filterSource, setFilterSource] = useState(null);
      const [activeTab, setActiveTab] = useState('open');
      const [attachments, setAttachments] = useState({});
      const [loadingAttachments, setLoadingAttachments] = useState({});
      const [showStatusDropdown, setShowStatusDropdown] = useState(null);

      const loadFeedback = () => {
        setLoading(true);
        fetch('${apiBase}/feedback?limit=100')
          .then(res => res.json())
          .then(data => {
            setFeedbackData(data.results || []);
            setLoading(false);
          })
          .catch(err => {
            console.error('Failed to load feedback:', err);
            setLoading(false);
          });
      };

      useEffect(() => {
        loadFeedback();
      }, []);

      const loadAttachments = async (feedbackId) => {
        if (attachments[feedbackId]) return;
        
        setLoadingAttachments(prev => ({ ...prev, [feedbackId]: true }));
        try {
          const res = await fetch(\`${apiBase}/feedback/\${feedbackId}/attachments\`);
          const data = await res.json();
          setAttachments(prev => ({ ...prev, [feedbackId]: data.attachments || [] }));
        } catch (err) {
          console.error('Failed to load attachments:', err);
        } finally {
          setLoadingAttachments(prev => ({ ...prev, [feedbackId]: false }));
        }
      };

      const updateStatus = async (feedbackId, newStatus) => {
        try {
          await fetch(\`${apiBase}/feedback/\${feedbackId}\`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: newStatus })
          });
          loadFeedback();
          setShowStatusDropdown(null);
        } catch (err) {
          console.error('Failed to update status:', err);
        }
      };

      const getSentimentColor = (sentiment) => {
        switch(sentiment) {
          case 'negative': return '#FF6B6B';
          case 'positive': return '#51CF66';
          case 'neutral': return '#94A3B8';
          case 'mixed': return '#FFB84D';
          default: return '#94A3B8';
        }
      };

      const getCategoryIcon = (category) => {
        switch(category) {
          case 'bug_report': return '🐛';
          case 'feature_request': return '✨';
          case 'performance': return '⚡';
          case 'ux_issue': return '🎨';
          case 'documentation': return '📚';
          default: return '💬';
        }
      };

      const getSourceIcon = (source) => {
        switch(source) {
          case 'discord': return '💬';
          case 'twitter': return '🐦';
          case 'support': return '🎫';
          case 'web': return '🌐';
          default: return '📝';
        }
      };

      const getSourceColor = (source) => {
        switch(source) {
          case 'discord': return '#5865F2';
          case 'twitter': return '#1DA1F2';
          case 'support': return '#F59E0B';
          case 'web': return '#10B981';
          default: return '#94A3B8';
        }
      };

      const getPriorityBadge = (priority) => {
        const labels = {
          1: { text: 'CRITICAL', color: '#EF4444', bg: '#FEE2E2' },
          2: { text: 'HIGH', color: '#F97316', bg: '#FFEDD5' },
          3: { text: 'MEDIUM', color: '#EAB308', bg: '#FEF9C3' },
          4: { text: 'LOW', color: '#84CC16', bg: '#ECFCCB' },
          5: { text: 'BACKLOG', color: '#94A3B8', bg: '#F1F5F9' }
        };
        return labels[priority] || labels[3];
      };

      const getStatusBadge = (status) => {
        const labels = {
          'new': { text: 'NEW', color: '#6366F1', bg: '#E0E7FF' },
          'triaged': { text: 'TRIAGED', color: '#8B5CF6', bg: '#EDE9FE' },
          'in_progress': { text: 'IN PROGRESS', color: '#F59E0B', bg: '#FEF3C7' },
          'resolved': { text: 'RESOLVED', color: '#10B981', bg: '#D1FAE5' },
          'closed': { text: 'CLOSED', color: '#6B7280', bg: '#F3F4F6' }
        };
        return labels[status] || labels['new'];
      };

      const formatDate = (timestamp) => {
        const date = new Date(timestamp);
        const now = new Date();
        const diffMs = now - date;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);

        if (diffMins < 60) return diffMins + 'm ago';
        if (diffHours < 24) return diffHours + 'h ago';
        return diffDays + 'd ago';
      };

      const isImageMimeType = (mimeType) => {
        return mimeType && mimeType.startsWith('image/');
      };

      const isVideoMimeType = (mimeType) => {
        return mimeType && mimeType.startsWith('video/');
      };

      const filteredDataByTab = feedbackData.filter(item => {
        if (activeTab === 'open') {
          return !item.status || item.status === 'new' || item.status === 'triaged' || item.status === 'in_progress';
        } else if (activeTab === 'resolved') {
          return item.status === 'resolved';
        } else if (activeTab === 'closed') {
          return item.status === 'closed';
        }
        return true;
      });

      const filteredData = filteredDataByTab.filter(item => {
        if (filterSentiment && item.ai_sentiment !== filterSentiment) return false;
        if (filterCategory && item.ai_category !== filterCategory) return false;
        if (filterSource && item.source !== filterSource) return false;
        return true;
      });

      const stats = {
        total: feedbackData.length,
        open: feedbackData.filter(f => !f.status || f.status === 'new' || f.status === 'triaged' || f.status === 'in_progress').length,
        resolved: feedbackData.filter(f => f.status === 'resolved').length,
        closed: feedbackData.filter(f => f.status === 'closed').length,
        critical: feedbackData.filter(f => f.priority <= 2).length,
        negative: feedbackData.filter(f => f.ai_sentiment === 'negative').length,
        avgConfidence: feedbackData.length > 0 
          ? (feedbackData.reduce((acc, f) => acc + (f.ai_confidence || 0), 0) / feedbackData.length * 100).toFixed(0)
          : 0
      };

      return React.createElement('div', {
        style: {
          minHeight: '100vh',
          background: 'linear-gradient(135deg, #0F172A 0%, #1E293B 50%, #334155 100%)',
          fontFamily: '"Inter", system-ui, sans-serif',
          color: '#F1F5F9',
          padding: '2rem',
          position: 'relative',
          overflow: 'hidden'
        }
      },
        // Background decoration
        React.createElement('div', {
          style: {
            position: 'absolute',
            top: '-10%',
            right: '-5%',
            width: '600px',
            height: '600px',
            background: 'radial-gradient(circle, rgba(99, 102, 241, 0.15) 0%, transparent 70%)',
            filter: 'blur(80px)',
            pointerEvents: 'none'
          }
        }),
        React.createElement('div', {
          style: {
            position: 'absolute',
            bottom: '-15%',
            left: '-10%',
            width: '800px',
            height: '800px',
            background: 'radial-gradient(circle, rgba(236, 72, 153, 0.1) 0%, transparent 70%)',
            filter: 'blur(100px)',
            pointerEvents: 'none'
          }
        }),

        // Header
        React.createElement(motion.div, {
          initial: { opacity: 0, y: -20 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.6 },
          style: { marginBottom: '3rem', position: 'relative', zIndex: 1 }
        },
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '0.5rem' } },
            React.createElement('div', {
              style: {
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                background: '#10B981',
                boxShadow: '0 0 20px rgba(16, 185, 129, 0.6)',
                animation: 'pulse 2s ease-in-out infinite'
              }
            }),
            React.createElement('h1', {
              style: {
                fontSize: '3rem',
                fontWeight: '700',
                margin: 0,
                background: 'linear-gradient(135deg, #F1F5F9 0%, #94A3B8 100%)',
                WebkitBackgroundClip: 'text',
                WebkitTextFillColor: 'transparent',
                letterSpacing: '-0.02em'
              }
            }, 'Feedback Triage')
          ),
          React.createElement('p', {
            style: {
              fontSize: '1.125rem',
              color: '#94A3B8',
              margin: 0,
              fontWeight: '400'
            }
          }, 'AI-powered feedback analysis and prioritization')
        ),

        // Stats Cards
        React.createElement(motion.div, {
          initial: { opacity: 0, y: 20 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.6, delay: 0.1 },
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '1rem',
            marginBottom: '2rem',
            position: 'relative',
            zIndex: 1
          }
        },
          [
            { label: 'Total', value: stats.total, icon: '📊', color: '#6366F1' },
            { label: 'Open', value: stats.open, icon: '📂', color: '#3B82F6' },
            { label: 'Resolved', value: stats.resolved, icon: '✅', color: '#10B981' },
            { label: 'Closed', value: stats.closed, icon: '🔒', color: '#6B7280' },
            { label: 'Critical', value: stats.critical, icon: '🔴', color: '#EF4444' },
            { label: 'AI Confidence', value: stats.avgConfidence + '%', icon: '🤖', color: '#8B5CF6' }
          ].map((stat, idx) =>
            React.createElement(motion.div, {
              key: idx,
              whileHover: { scale: 1.02, y: -4 },
              transition: { duration: 0.2 },
              style: {
                background: 'rgba(255, 255, 255, 0.05)',
                backdropFilter: 'blur(20px)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: '0.75rem',
                padding: '1rem',
                position: 'relative',
                overflow: 'hidden'
              }
            },
              React.createElement('div', {
                style: {
                  position: 'absolute',
                  top: 0,
                  right: 0,
                  width: '80px',
                  height: '80px',
                  background: 'radial-gradient(circle at top right, ' + stat.color + '20, transparent)',
                  pointerEvents: 'none'
                }
              }),
              React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.25rem' } },
                React.createElement('span', { style: { fontSize: '1.25rem' } }, stat.icon),
                React.createElement('span', {
                  style: {
                    fontSize: '0.75rem',
                    color: '#94A3B8',
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    fontWeight: '600'
                  }
                }, stat.label)
              ),
              React.createElement('div', {
                style: { fontSize: '2rem', fontWeight: '700', color: stat.color }
              }, stat.value)
            )
          )
        ),

        // Tabs
        React.createElement(motion.div, {
          initial: { opacity: 0 },
          animate: { opacity: 1 },
          transition: { duration: 0.6, delay: 0.15 },
          style: {
            display: 'flex',
            gap: '0.5rem',
            marginBottom: '2rem',
            position: 'relative',
            zIndex: 1,
            borderBottom: '2px solid rgba(255, 255, 255, 0.1)',
            paddingBottom: '0.5rem'
          }
        },
          ['open', 'resolved', 'closed'].map(tab =>
            React.createElement('button', {
              key: tab,
              onClick: () => setActiveTab(tab),
              style: {
                padding: '0.75rem 1.5rem',
                borderRadius: '0.5rem 0.5rem 0 0',
                border: 'none',
                background: activeTab === tab 
                  ? 'rgba(99, 102, 241, 0.2)'
                  : 'transparent',
                color: activeTab === tab ? '#818CF8' : '#94A3B8',
                cursor: 'pointer',
                fontSize: '0.875rem',
                fontWeight: '600',
                textTransform: 'uppercase',
                transition: 'all 0.2s',
                borderBottom: activeTab === tab ? '2px solid #6366F1' : 'none',
                letterSpacing: '0.05em'
              }
            }, tab + ' (' + (tab === 'open' ? stats.open : tab === 'resolved' ? stats.resolved : stats.closed) + ')')
          )
        ),

        // Filters
        React.createElement(motion.div, {
          initial: { opacity: 0, y: 20 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.6, delay: 0.2 },
          style: {
            display: 'flex',
            gap: '1rem',
            marginBottom: '2rem',
            flexWrap: 'wrap',
            position: 'relative',
            zIndex: 1
          }
        },
          React.createElement('span', {
            style: {
              fontSize: '0.875rem',
              color: '#94A3B8',
              display: 'flex',
              alignItems: 'center',
              fontWeight: '600'
            }
          }, 'FILTERS:'),
          
          // Source filters
          React.createElement('div', { style: { display: 'flex', gap: '0.5rem', alignItems: 'center' } },
            React.createElement('span', { style: { fontSize: '0.75rem', color: '#64748B' } }, 'Source:'),
            ['web', 'discord', 'twitter', 'support'].map(source =>
              React.createElement('button', {
                key: source,
                onClick: () => setFilterSource(filterSource === source ? null : source),
                style: {
                  padding: '0.5rem 0.75rem',
                  borderRadius: '0.5rem',
                  border: filterSource === source ? '2px solid ' + getSourceColor(source) : '1px solid rgba(255, 255, 255, 0.1)',
                  background: filterSource === source 
                    ? getSourceColor(source) + '20'
                    : 'rgba(255, 255, 255, 0.05)',
                  color: filterSource === source ? getSourceColor(source) : '#94A3B8',
                  cursor: 'pointer',
                  fontSize: '0.75rem',
                  fontWeight: '600',
                  textTransform: 'capitalize',
                  transition: 'all 0.2s',
                  backdropFilter: 'blur(10px)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.25rem'
                }
              }, getSourceIcon(source), ' ', source)
            )
          ),
          
          React.createElement('div', { style: { width: '1px', height: '2rem', background: 'rgba(255, 255, 255, 0.1)' } }),
          
          // Sentiment filters
          ['negative', 'positive', 'neutral'].map(sentiment =>
            React.createElement('button', {
              key: sentiment,
              onClick: () => setFilterSentiment(filterSentiment === sentiment ? null : sentiment),
              style: {
                padding: '0.5rem 0.75rem',
                borderRadius: '0.5rem',
                border: filterSentiment === sentiment ? '2px solid ' + getSentimentColor(sentiment) : '1px solid rgba(255, 255, 255, 0.1)',
                background: filterSentiment === sentiment 
                  ? getSentimentColor(sentiment) + '20'
                  : 'rgba(255, 255, 255, 0.05)',
                color: filterSentiment === sentiment ? getSentimentColor(sentiment) : '#94A3B8',
                cursor: 'pointer',
                fontSize: '0.75rem',
                fontWeight: '600',
                textTransform: 'capitalize',
                transition: 'all 0.2s',
                backdropFilter: 'blur(10px)'
              }
            }, sentiment)
          ),
          
          React.createElement('div', { style: { width: '1px', height: '2rem', background: 'rgba(255, 255, 255, 0.1)' } }),
          
          // Category filters
          ['bug_report', 'feature_request', 'performance'].map(category =>
            React.createElement('button', {
              key: category,
              onClick: () => setFilterCategory(filterCategory === category ? null : category),
              style: {
                padding: '0.5rem 0.75rem',
                borderRadius: '0.5rem',
                border: filterCategory === category ? '2px solid #6366F1' : '1px solid rgba(255, 255, 255, 0.1)',
                background: filterCategory === category 
                  ? 'rgba(99, 102, 241, 0.2)'
                  : 'rgba(255, 255, 255, 0.05)',
                color: filterCategory === category ? '#818CF8' : '#94A3B8',
                cursor: 'pointer',
                fontSize: '0.75rem',
                fontWeight: '600',
                transition: 'all 0.2s',
                backdropFilter: 'blur(10px)'
              }
            }, getCategoryIcon(category) + ' ' + category.replace('_', ' '))
          )
        ),

        // Feedback List
        React.createElement('div', { style: { position: 'relative', zIndex: 1 } },
          React.createElement(AnimatePresence, { mode: 'popLayout' },
            loading ? (
              React.createElement(motion.div, {
                key: 'loading',
                initial: { opacity: 0 },
                animate: { opacity: 1 },
                exit: { opacity: 0 },
                style: { textAlign: 'center', padding: '4rem', color: '#94A3B8' }
              },
                React.createElement('div', {
                  style: {
                    width: '60px',
                    height: '60px',
                    border: '4px solid rgba(99, 102, 241, 0.2)',
                    borderTop: '4px solid #6366F1',
                    borderRadius: '50%',
                    margin: '0 auto 1rem',
                    animation: 'spin 1s linear infinite'
                  }
                }),
                'Loading feedback...'
              )
            ) : filteredData.length === 0 ? (
              React.createElement(motion.div, {
                key: 'empty',
                initial: { opacity: 0, scale: 0.9 },
                animate: { opacity: 1, scale: 1 },
                style: {
                  textAlign: 'center',
                  padding: '4rem',
                  background: 'rgba(255, 255, 255, 0.05)',
                  borderRadius: '1rem',
                  border: '1px solid rgba(255, 255, 255, 0.1)'
                }
              },
                React.createElement('div', { style: { fontSize: '3rem', marginBottom: '1rem' } }, '🔍'),
                React.createElement('div', { style: { fontSize: '1.25rem', color: '#94A3B8' } },
                  'No feedback in this category'
                )
              )
            ) : (
              React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '1rem' } },
                filteredData.map((item, idx) => {
                  const priorityInfo = getPriorityBadge(item.priority);
                  const statusInfo = getStatusBadge(item.status || 'new');
                  const isExpanded = selectedFeedback?.id === item.id;
                  const itemAttachments = attachments[item.id] || [];
                  
                  return React.createElement(motion.div, {
                    key: item.id,
                    layout: true,
                    initial: { opacity: 0, y: 20 },
                    animate: { opacity: 1, y: 0 },
                    exit: { opacity: 0, scale: 0.9 },
                    transition: { duration: 0.3, delay: idx * 0.05 },
                    whileHover: { scale: 1.005 },
                    onClick: (e) => {
                      if (!e.target.closest('.status-dropdown')) {
                        const newSelected = isExpanded ? null : item;
                        setSelectedFeedback(newSelected);
                        if (newSelected) loadAttachments(item.id);
                      }
                    },
                    style: {
                      background: 'rgba(255, 255, 255, 0.05)',
                      backdropFilter: 'blur(20px)',
                      border: isExpanded 
                        ? '2px solid rgba(99, 102, 241, 0.5)'
                        : '1px solid rgba(255, 255, 255, 0.1)',
                      borderRadius: '1rem',
                      padding: '1.5rem',
                      cursor: 'pointer',
                      position: 'relative',
                      overflow: 'hidden',
                      transition: 'all 0.2s'
                    }
                  },
                    // Priority bar
                    React.createElement('div', {
                      style: {
                        position: 'absolute',
                        left: 0,
                        top: 0,
                        bottom: 0,
                        width: '4px',
                        background: priorityInfo.color
                      }
                    }),
                    
                    // Header
                    React.createElement('div', {
                      style: {
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        marginBottom: '1rem',
                        marginLeft: '1rem'
                      }
                    },
                      React.createElement('div', { style: { flex: 1 } },
                        React.createElement('div', {
                          style: {
                            display: 'flex',
                            gap: '0.5rem',
                            alignItems: 'center',
                            marginBottom: '0.5rem',
                            flexWrap: 'wrap'
                          }
                        },
                          // Status dropdown
                          React.createElement('div', {
                            className: 'status-dropdown',
                            style: { position: 'relative' }
                          },
                            React.createElement('button', {
                              onClick: (e) => {
                                e.stopPropagation();
                                setShowStatusDropdown(showStatusDropdown === item.id ? null : item.id);
                              },
                              style: {
                                fontSize: '0.75rem',
                                padding: '0.25rem 0.75rem',
                                borderRadius: '0.375rem',
                                background: statusInfo.bg,
                                color: statusInfo.color,
                                fontWeight: '700',
                                letterSpacing: '0.05em',
                                border: 'none',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '0.25rem'
                              }
                            }, statusInfo.text, ' ▼'),
                            
                            showStatusDropdown === item.id && React.createElement('div', {
                              style: {
                                position: 'absolute',
                                top: '100%',
                                left: 0,
                                marginTop: '0.25rem',
                                background: 'rgba(30, 41, 59, 0.98)',
                                backdropFilter: 'blur(20px)',
                                border: '1px solid rgba(255, 255, 255, 0.1)',
                                borderRadius: '0.5rem',
                                padding: '0.5rem',
                                zIndex: 1000,
                                minWidth: '150px',
                                boxShadow: '0 10px 40px rgba(0, 0, 0, 0.3)'
                              },
                              onClick: (e) => e.stopPropagation()
                            },
                              ['new', 'triaged', 'in_progress', 'resolved', 'closed'].map(status => {
                                const badge = getStatusBadge(status);
                                return React.createElement('button', {
                                  key: status,
                                  onClick: () => updateStatus(item.id, status),
                                  style: {
                                    width: '100%',
                                    padding: '0.5rem',
                                    border: 'none',
                                    background: item.status === status ? 'rgba(99, 102, 241, 0.2)' : 'transparent',
                                    color: badge.color,
                                    textAlign: 'left',
                                    cursor: 'pointer',
                                    borderRadius: '0.25rem',
                                    fontSize: '0.75rem',
                                    fontWeight: '600',
                                    marginBottom: '0.25rem'
                                  }
                                }, badge.text);
                              })
                            )
                          ),
                          
                          React.createElement('span', {
                            style: {
                              fontSize: '0.75rem',
                              padding: '0.25rem 0.75rem',
                              borderRadius: '0.375rem',
                              background: priorityInfo.bg,
                              color: priorityInfo.color,
                              fontWeight: '700',
                              letterSpacing: '0.05em'
                            }
                          }, priorityInfo.text),
                          
                          React.createElement('span', {
                            style: {
                              fontSize: '0.75rem',
                              padding: '0.25rem 0.75rem',
                              borderRadius: '0.375rem',
                              background: getSourceColor(item.source) + '20',
                              color: getSourceColor(item.source),
                              fontWeight: '600',
                              textTransform: 'capitalize'
                            }
                          }, getSourceIcon(item.source), ' ', item.source),
                          
                          item.ai_sentiment && React.createElement('span', {
                            style: {
                              fontSize: '0.75rem',
                              padding: '0.25rem 0.75rem',
                              borderRadius: '0.375rem',
                              background: getSentimentColor(item.ai_sentiment) + '20',
                              color: getSentimentColor(item.ai_sentiment),
                              fontWeight: '600',
                              textTransform: 'capitalize'
                            }
                          }, item.ai_sentiment),
                          
                          item.ai_category && React.createElement('span', { style: { fontSize: '1.25rem' } },
                            getCategoryIcon(item.ai_category)
                          ),
                          
                          item.ai_category && React.createElement('span', {
                            style: {
                              fontSize: '0.75rem',
                              color: '#94A3B8',
                              textTransform: 'capitalize'
                            }
                          }, item.ai_category.replace('_', ' '))
                        ),
                        React.createElement('div', {
                          style: { fontSize: '0.875rem', color: '#64748B' }
                        }, 'ID #' + item.id + ' • ' + formatDate(item.created_at))
                      ),
                      
                      item.ai_confidence && React.createElement('div', {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.5rem',
                          padding: '0.5rem 0.75rem',
                          background: 'rgba(16, 185, 129, 0.1)',
                          borderRadius: '0.5rem',
                          border: '1px solid rgba(16, 185, 129, 0.2)'
                        }
                      },
                        React.createElement('span', { style: { fontSize: '0.875rem', color: '#10B981' } }, '🤖'),
                        React.createElement('span', {
                          style: { fontSize: '0.875rem', fontWeight: '600', color: '#10B981' }
                        }, Math.round(item.ai_confidence * 100) + '%')
                      )
                    ),
                    
                    // Feedback text
                    React.createElement('div', { style: { marginLeft: '1rem', marginBottom: isExpanded ? '1rem' : 0 } },
                      React.createElement('p', {
                        style: {
                          fontSize: '1rem',
                          lineHeight: '1.6',
                          color: '#E2E8F0',
                          margin: 0
                        }
                      }, '"' + item.feedback_text + '"')
                    ),
                    
                    // Expanded content
                    isExpanded && React.createElement(motion.div, {
                      initial: { opacity: 0, height: 0 },
                      animate: { opacity: 1, height: 'auto' },
                      exit: { opacity: 0, height: 0 },
                      style: {
                        marginLeft: '1rem',
                        marginTop: '1rem',
                        paddingTop: '1rem',
                        borderTop: '1px solid rgba(255, 255, 255, 0.1)'
                      }
                    },
                      // AI Summary
                      item.ai_summary && React.createElement('div', { style: { marginBottom: '1.5rem' } },
                        React.createElement('div', {
                          style: {
                            fontSize: '0.75rem',
                            color: '#94A3B8',
                            marginBottom: '0.5rem',
                            textTransform: 'uppercase',
                            letterSpacing: '0.05em',
                            fontWeight: '600'
                          }
                        }, '🤖 AI Summary'),
                        React.createElement('p', {
                          style: {
                            fontSize: '0.9375rem',
                            lineHeight: '1.6',
                            color: '#CBD5E1',
                            margin: 0,
                            fontStyle: 'italic'
                          }
                        }, item.ai_summary)
                      ),
                      
                      // Attachments
                      React.createElement('div', { style: { marginTop: '1.5rem' } },
                        React.createElement('div', {
                          style: {
                            fontSize: '0.75rem',
                            color: '#94A3B8',
                            marginBottom: '0.75rem',
                            textTransform: 'uppercase',
                            letterSpacing: '0.05em',
                            fontWeight: '600'
                          }
                        }, '📎 Attachments (' + (loadingAttachments[item.id] ? '...' : itemAttachments.length) + ')'),
                        
                        loadingAttachments[item.id] ? React.createElement('div', {
                          style: { color: '#64748B', fontSize: '0.875rem' }
                        }, 'Loading attachments...') : itemAttachments.length === 0 ? React.createElement('div', {
                          style: { color: '#64748B', fontSize: '0.875rem' }
                        }, 'No attachments') : React.createElement('div', {
                          style: {
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
                            gap: '0.75rem'
                          }
                        },
                          itemAttachments.map(att =>
                            React.createElement('div', {
                              key: att.id,
                              style: {
                                background: 'rgba(255, 255, 255, 0.05)',
                                border: '1px solid rgba(255, 255, 255, 0.1)',
                                borderRadius: '0.5rem',
                                overflow: 'hidden',
                                cursor: 'pointer'
                              },
                              onClick: (e) => {
                                e.stopPropagation();
                                window.open(\`${apiBase}/attachments/\${att.id}\`, '_blank');
                              }
                            },
                              isImageMimeType(att.mime_type) ? React.createElement('img', {
                                src: \`${apiBase}/attachments/\${att.id}\`,
                                alt: att.filename,
                                style: {
                                  width: '100%',
                                  height: '120px',
                                  objectFit: 'cover'
                                }
                              }) : isVideoMimeType(att.mime_type) ? React.createElement('video', {
                                src: \`${apiBase}/attachments/\${att.id}\`,
                                style: {
                                  width: '100%',
                                  height: '120px',
                                  objectFit: 'cover',
                                  background: '#000'
                                },
                                controls: true
                              }) : React.createElement('div', {
                                style: {
                                  height: '120px',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: '3rem',
                                  background: 'rgba(99, 102, 241, 0.1)'
                                }
                              }, '📄'),
                              
                              React.createElement('div', {
                                style: { padding: '0.5rem' }
                              },
                                React.createElement('div', {
                                  style: {
                                    fontSize: '0.75rem',
                                    color: '#E2E8F0',
                                    fontWeight: '600',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap'
                                  }
                                }, att.filename),
                                React.createElement('div', {
                                  style: {
                                    fontSize: '0.65rem',
                                    color: '#64748B',
                                    marginTop: '0.25rem'
                                  }
                                }, (att.size_bytes / 1024).toFixed(1) + ' KB')
                              )
                            )
                          )
                        )
                      )
                    )
                  );
                })
              )
            )
          )
        ),

        // CSS
        React.createElement('style', null, \`
          @keyframes pulse {
            0%, 100% { opacity: 1; }
            50% { opacity: 0.5; }
          }
          @keyframes spin {
            to { transform: rotate(360deg); }
          }
          @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap');
        \`)
      );
    }

    const root = ReactDOM.createRoot(document.getElementById('root'));
    root.render(React.createElement(FeedbackTriageDashboard));
  </script>
</body>
</html>`;

	return new Response(html, {
	  headers: { 'Content-Type': 'text/html; charset=utf-8' }
	});
  }
  
  export default {
	async fetch(request: Request, env: Env): Promise<Response> {
	  const url = new URL(request.url);
  
	  // ----------------------------
	  // BASIC
	  // ----------------------------
  
	  if (url.pathname === "/health") {
		return new Response("ok");
	  }

	  // Serve dashboard UI on root (GET /)
	  if (url.pathname === "/" && request.method === "GET") {
		return serveDashboardUI(url.origin);
	  }

	  if (url.pathname === "/ingest/support" && request.method === "POST") {
		const auth = requireIngestAuth(request, env);
		if (auth) return auth;
	  
		const body = await request.json().catch(() => null) as any;
		const ticketId = body?.ticket_id ?? body?.source_ref ?? "unknown";
		const reporter = body?.reporter_name ?? "Support User";
		const email = body?.reporter_email ?? null;
		const message = body?.message ?? body?.feedback_text;
	  
		if (!message || typeof message !== "string") {
		  return Response.json({ error: "message is required" }, { status: 400 });
		}
	  
		const text = `Support Ticket ${ticketId}\n\n${message}\n\nReporter: ${reporter}${email ? ` (${email})` : ""}`;
	  
		const { feedback, ai_analysis } = await createFeedbackInternal(env, {
		  source: "support",
		  feedback_text: text,
		  source_ref: String(ticketId),
		  reporter_name: reporter,
		  reporter_email: email ?? undefined,
		  auto_analyze: true,
		});
	  
		return Response.json({ success: true, feedback, ai_analysis }, { status: 201 });
	  }
	  
	  if (url.pathname === "/ingest/discord" && request.method === "POST") {
		const auth = requireIngestAuth(request, env);
		if (auth) return auth;
	  
		const d = await request.json().catch(() => null) as any;
		if (!d) return Response.json({ error: "Invalid JSON" }, { status: 400 });
	  
		// Accept either:
		// - raw Discord message relay shape
		// - a simplified forwarder shape
		const content = d.content ?? d.message ?? "(no content)";
		const username = d.author?.username ?? d.username ?? "discord-user";
		const channel = d.channel_id ? `channel:${d.channel_id}` : (d.channel ?? "discord");
	  
		const text = `Discord feedback (${channel})\n\n${content}\n\nUser: ${username}`;
	  
		const { feedback, ai_analysis } = await createFeedbackInternal(env, {
		  source: "discord",
		  feedback_text: text,
		  source_ref: channel,
		  reporter_name: username,
		  auto_analyze: true,
		});
	  
		return Response.json({ success: true, feedback, ai_analysis }, { status: 201 });
	  }
	  
	  if (url.pathname === "/ingest/twitter" && request.method === "POST") {
		const auth = requireIngestAuth(request, env);
		if (auth) return auth;
	  
		const t = await request.json().catch(() => null) as any;
		if (!t) return Response.json({ error: "Invalid JSON" }, { status: 400 });
	  
		// Accept a simple payload from your script
		const tweetText = t.text ?? t.tweet_text ?? t.feedback_text;
		const handle = t.handle ?? t.username ?? "unknown";
		const tweetId = t.tweet_id ?? t.id ?? "";
		const urlRef = t.url ?? (tweetId ? `https://x.com/${handle}/status/${tweetId}` : "x");
	  
		if (!tweetText || typeof tweetText !== "string") {
		  return Response.json({ error: "text is required" }, { status: 400 });
		}
	  
		const text = `X/Twitter feedback\n\n@${handle}: ${tweetText}\n\nRef: ${urlRef}`;
	  
		const { feedback, ai_analysis } = await createFeedbackInternal(env, {
		  source: "twitter",
		  feedback_text: text,
		  source_ref: urlRef,
		  reporter_name: handle,
		  auto_analyze: true,
		});
	  
		return Response.json({ success: true, feedback, ai_analysis }, { status: 201 });
	  }
	  

	  // ----------------------------
	  // AI: Analyze existing feedback (POST /feedback/:id/analyze)
	  // ----------------------------
	  if (request.method === "POST" && /^\/feedback\/\d+\/analyze$/.test(url.pathname)) {
		const feedbackId = Number(url.pathname.split("/")[2]);
		if (!feedbackId) {
		  return Response.json({ error: "Invalid feedback id" }, { status: 400 });
		}
  
		// Fetch feedback
		const feedback = await env.feedback_db
		  .prepare("SELECT id, feedback_text, updated_at FROM feedback WHERE id = ?")
		  .bind(feedbackId)
		  .first<{ id: number; feedback_text: string; updated_at: number }>();
  
		if (!feedback) {
		  return Response.json({ error: "Feedback not found", feedback_id: feedbackId }, { status: 404 });
		}
  
		// Caching: if ai_analysis exists and is newer than updated_at, return cached
		const existing = await env.feedback_db
		  .prepare("SELECT * FROM ai_analysis WHERE feedback_id = ?")
		  .bind(feedbackId)
		  .first<any>();
  
		if (existing && typeof existing.analyzed_at === "number" && existing.analyzed_at > feedback.updated_at) {
		  return Response.json({
			success: true,
			feedback_id: feedbackId,
			analysis: existing,
			cached: true,
		  });
		}
  
		const analysis = await analyzeFeedback(env, feedback.feedback_text);
		if (!analysis) {
		  return Response.json(
			{
			  error: "AI analysis failed",
			  hint: "Check wrangler tail logs. Could be timeout or invalid JSON output.",
			},
			{ status: 500 }
		  );
		}
  
		const analyzedAt = Date.now();
		const modelUsed = "@cf/meta/llama-3.1-8b-instruct";
  
		if (existing) {
		  await env.feedback_db
			.prepare(
			  `UPDATE ai_analysis
			   SET summary = ?,
				   sentiment = ?,
				   category = ?,
				   subcategory = ?,
				   suggested_priority = ?,
				   suggested_routing = ?,
				   confidence_score = ?,
				   model_used = ?,
				   analyzed_at = ?
			   WHERE feedback_id = ?`
			)
			.bind(
			  analysis.summary,
			  analysis.sentiment,
			  analysis.category,
			  analysis.subcategory || null,
			  analysis.suggested_priority,
			  analysis.suggested_routing || null,
			  analysis.confidence_score,
			  modelUsed,
			  analyzedAt,
			  feedbackId
			)
			.run();
		} else {
		  await env.feedback_db
			.prepare(
			  `INSERT INTO ai_analysis
			   (feedback_id, summary, sentiment, category, subcategory,
				suggested_priority, suggested_routing, confidence_score,
				model_used, analyzed_at)
			   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(
			  feedbackId,
			  analysis.summary,
			  analysis.sentiment,
			  analysis.category,
			  analysis.subcategory || null,
			  analysis.suggested_priority,
			  analysis.suggested_routing || null,
			  analysis.confidence_score,
			  modelUsed,
			  analyzedAt
			)
			.run();
		}
  
		// Optional: reflect AI priority into feedback.priority (helps triage immediately)
		await env.feedback_db
		  .prepare("UPDATE feedback SET priority = ?, updated_at = ? WHERE id = ?")
		  .bind(analysis.suggested_priority, Date.now(), feedbackId)
		  .run();
  
		// Log event
		await env.feedback_db
		  .prepare(
			`INSERT INTO triage_log
			 (feedback_id, action_type, action_value, performed_by, performed_at)
			 VALUES (?, 'ai_analyzed', ?, 'system', ?)`
		  )
		  .bind(
			feedbackId,
			JSON.stringify({
			  category: analysis.category,
			  sentiment: analysis.sentiment,
			  suggested_priority: analysis.suggested_priority,
			  confidence: analysis.confidence_score,
			}),
			analyzedAt
		  )
		  .run();
  
		const saved = await env.feedback_db
		  .prepare("SELECT * FROM ai_analysis WHERE feedback_id = ?")
		  .bind(feedbackId)
		  .first<any>();
  
		return Response.json({
		  success: true,
		  feedback_id: feedbackId,
		  analysis: saved,
		  was_updated: !!existing,
		  cached: false,
		});
	  }
  
	  // ----------------------------
	  // R2 ATTACHMENTS
	  // ----------------------------
  
	  // Upload attachment (POST /feedback/:id/attachments)
	  if (request.method === "POST" && /^\/feedback\/\d+\/attachments$/.test(url.pathname)) {
		const feedbackId = Number(url.pathname.split("/")[2]);
  
		// 1) Check feedback exists
		const exists = await env.feedback_db
		  .prepare("SELECT id FROM feedback WHERE id = ?")
		  .bind(feedbackId)
		  .first();
  
		if (!exists) {
		  return Response.json({ error: "Feedback not found", feedback_id: feedbackId }, { status: 404 });
		}
  
		// 2) Validate content type
		const contentType = request.headers.get("content-type") || "";
		if (!contentType.includes("multipart/form-data")) {
		  return Response.json(
			{
			  error: "Invalid content type",
			  expected: "multipart/form-data",
			  received: contentType || "none",
			  hint: 'Use curl -F "file=@path" or browser FormData',
			},
			{ status: 400 }
		  );
		}
  
		// 3) Parse form data
		let form: FormData;
		try {
		  form = await request.formData();
		} catch (e) {
		  return Response.json(
			{ error: "Failed to parse form data", details: e instanceof Error ? e.message : "Unknown error" },
			{ status: 400 }
		  );
		}
  
		const file = form.get("file");
		if (!(file instanceof File)) {
		  return Response.json(
			{ error: "Missing file field", field_required: "file", hint: 'Include the file as "file" in multipart form data' },
			{ status: 400 }
		  );
		}
  
		// 4) Validate file size
		if (file.size === 0) return Response.json({ error: "File is empty" }, { status: 400 });
		if (file.size > MAX_FILE_SIZE) {
		  return Response.json(
			{
			  error: "File too large",
			  max_size_bytes: MAX_FILE_SIZE,
			  max_size_mb: MAX_FILE_SIZE / (1024 * 1024),
			  received_bytes: file.size,
			  received_mb: Number(file.size / (1024 * 1024)).toFixed(2),
			},
			{ status: 413 }
		  );
		}
  
		// 5) Validate MIME type
		if (!isAllowedMimeType(file.type)) {
		  return Response.json(
			{ error: "File type not allowed", received: file.type, allowed: Array.from(ALLOWED_MIME_TYPES) },
			{ status: 400 }
		  );
		}
  
		// 6) Upload to R2
		const r2Key = generateR2Key(feedbackId, file.name);
		const now = Date.now();
  
		try {
		  await env.ATTACHMENTS_BUCKET.put(r2Key, file.stream(), {
			httpMetadata: { contentType: file.type },
			customMetadata: {
			  feedbackId: String(feedbackId),
			  originalFilename: file.name,
			  uploadedAt: String(now),
			},
		  });
		} catch (e) {
		  return Response.json(
			{ error: "Failed to upload to R2", details: e instanceof Error ? e.message : "Unknown error" },
			{ status: 500 }
		  );
		}
  
		// 7) Save metadata in D1 (and audit log)
		try {
		  const result = await env.feedback_db
			.prepare(
			  `INSERT INTO attachments
			   (feedback_id, r2_key, filename, mime_type, size_bytes, uploaded_at)
			   VALUES (?, ?, ?, ?, ?, ?)`
			)
			.bind(feedbackId, r2Key, file.name, file.type, file.size, now)
			.run();
  
		  await env.feedback_db
			.prepare(
			  `INSERT INTO triage_log
			   (feedback_id, action_type, action_value, performed_by, performed_at)
			   VALUES (?, 'attachment_added', ?, 'system', ?)`
			)
			.bind(
			  feedbackId,
			  JSON.stringify({ filename: file.name, size_bytes: file.size, r2_key: r2Key }),
			  now
			)
			.run();
  
		  return Response.json(
			{
			  success: true,
			  attachment: {
				id: result.meta?.last_row_id ?? null,
				feedback_id: feedbackId,
				r2_key: r2Key,
				filename: file.name,
				mime_type: file.type,
				size_bytes: file.size,
				uploaded_at: now,
			  },
			},
			{ status: 201 }
		  );
		} catch (e) {
		  // best-effort cleanup if D1 insert fails
		  try {
			await env.ATTACHMENTS_BUCKET.delete(r2Key);
		  } catch {
			// ignore
		  }
  
		  return Response.json(
			{ error: "Failed to save attachment metadata", details: e instanceof Error ? e.message : "Unknown error" },
			{ status: 500 }
		  );
		}
	  }
  
	  // List attachments (GET /feedback/:id/attachments)
	  if (request.method === "GET" && /^\/feedback\/\d+\/attachments$/.test(url.pathname)) {
		const feedbackId = Number(url.pathname.split("/")[2]);
  
		const feedback = await env.feedback_db
		  .prepare("SELECT id, feedback_text, status FROM feedback WHERE id = ?")
		  .bind(feedbackId)
		  .first();
  
		if (!feedback) {
		  return Response.json({ error: "Feedback not found", feedback_id: feedbackId }, { status: 404 });
		}
  
		const { results } = await env.feedback_db
		  .prepare(
			`SELECT id, feedback_id, r2_key, filename, mime_type, size_bytes, uploaded_at
			 FROM attachments
			 WHERE feedback_id = ?
			 ORDER BY uploaded_at DESC`
		  )
		  .bind(feedbackId)
		  .all();
  
		return Response.json({
		  feedback_id: feedbackId,
		  feedback_text: (feedback as any).feedback_text,
		  status: (feedback as any).status,
		  attachments: results,
		  count: results.length,
		});
	  }
  
	  // Download attachment (GET /attachments/:id)
	  if (request.method === "GET" && /^\/attachments\/\d+$/.test(url.pathname)) {
		const attachmentId = Number(url.pathname.split("/")[2]);
  
		const attachment = await env.feedback_db
		  .prepare("SELECT * FROM attachments WHERE id = ?")
		  .bind(attachmentId)
		  .first();
  
		if (!attachment) {
		  return Response.json({ error: "Attachment not found", attachment_id: attachmentId }, { status: 404 });
		}
  
		const a = attachment as any;
		const obj = await env.ATTACHMENTS_BUCKET.get(a.r2_key);
  
		if (!obj) {
		  return Response.json(
			{ error: "Attachment file not found in R2", attachment_id: attachmentId, r2_key: a.r2_key },
			{ status: 404 }
		  );
		}
  
		return new Response(obj.body, {
		  headers: {
			"Content-Type": a.mime_type,
			"Content-Length": String(a.size_bytes),
			"Content-Disposition": `attachment; filename="${a.filename}"`,
		  },
		});
	  }
  
	  // ----------------------------
	  // FEEDBACK CORE
	  // ----------------------------
  
	  // Create feedback (POST /feedback) + optional auto AI analysis
	  if (url.pathname === "/feedback" && request.method === "POST") {
		const body = (await request.json().catch(() => null)) as
		  | {
			  feedback_text?: string;
			  source?: string;
			  source_ref?: string;
			  reporter_name?: string;
			  reporter_email?: string;
			  auto_analyze?: boolean;
			}
		  | null;
  
		if (!body?.feedback_text) {
		  return Response.json({ error: "feedback_text is required" }, { status: 400 });
		}
  
		const now = Date.now();
  
		// NOTE: schema.sql may include more columns; this insert is conservative.
		// If your schema has extra columns, keep them nullable or add them here.
		const result = await env.feedback_db
		  .prepare(
			`INSERT INTO feedback (feedback_text, source, created_at, updated_at)
			 VALUES (?, ?, ?, ?)`
		  )
		  .bind(body.feedback_text, body.source ?? null, now, now)
		  .run();
  
		const feedbackId = Number(result.meta?.last_row_id ?? 0);
  
		// default behaviour: auto-analyse unless explicitly disabled
		const shouldAnalyze = body.auto_analyze !== false;
  
		let aiAnalysis: AIAnalysisResult | null = null;
  
		if (shouldAnalyze && feedbackId) {
		  aiAnalysis = await analyzeFeedback(env, body.feedback_text);
  
		  if (aiAnalysis) {
			const analyzedAt = Date.now();
			const modelUsed = "@cf/meta/llama-3.1-8b-instruct";
  
			// Upsert analysis (feedback_id is UNIQUE in schema)
			await env.feedback_db
			  .prepare(
				`INSERT INTO ai_analysis
				 (feedback_id, summary, sentiment, category, subcategory,
				  suggested_priority, suggested_routing, confidence_score,
				  model_used, analyzed_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(feedback_id) DO UPDATE SET
				   summary=excluded.summary,
				   sentiment=excluded.sentiment,
				   category=excluded.category,
				   subcategory=excluded.subcategory,
				   suggested_priority=excluded.suggested_priority,
				   suggested_routing=excluded.suggested_routing,
				   confidence_score=excluded.confidence_score,
				   model_used=excluded.model_used,
				   analyzed_at=excluded.analyzed_at`
			  )
			  .bind(
				feedbackId,
				aiAnalysis.summary,
				aiAnalysis.sentiment,
				aiAnalysis.category,
				aiAnalysis.subcategory || null,
				aiAnalysis.suggested_priority,
				aiAnalysis.suggested_routing || null,
				aiAnalysis.confidence_score,
				modelUsed,
				analyzedAt
			  )
			  .run();
  
			// reflect AI priority into feedback (useful for triage)
			await env.feedback_db
			  .prepare("UPDATE feedback SET priority = ?, updated_at = ? WHERE id = ?")
			  .bind(aiAnalysis.suggested_priority, Date.now(), feedbackId)
			  .run();
  
			await env.feedback_db
			  .prepare(
				`INSERT INTO triage_log
				 (feedback_id, action_type, action_value, performed_by, performed_at)
				 VALUES (?, 'ai_analyzed', ?, 'system', ?)`
			  )
			  .bind(
				feedbackId,
				JSON.stringify({
				  category: aiAnalysis.category,
				  sentiment: aiAnalysis.sentiment,
				  suggested_priority: aiAnalysis.suggested_priority,
				  confidence: aiAnalysis.confidence_score,
				}),
				analyzedAt
			  )
			  .run();
		  }
		}
  
		const created = await env.feedback_db
		  .prepare("SELECT * FROM feedback WHERE id = ?")
		  .bind(feedbackId)
		  .first<any>();
  
		const savedAnalysis = await env.feedback_db
		  .prepare("SELECT * FROM ai_analysis WHERE feedback_id = ?")
		  .bind(feedbackId)
		  .first<any>();
  
		return Response.json(
		  {
			success: true,
			feedback: created ?? null,
			ai_analysis: savedAnalysis ?? null,
		  },
		  { status: 201 }
		);
	  }
  
	  // Update feedback (PATCH /feedback/:id)
	  if (url.pathname.startsWith("/feedback/") && request.method === "PATCH") {
		const id = Number(url.pathname.split("/")[2]);
		if (!id) return Response.json({ error: "Invalid feedback id" }, { status: 400 });
  
		const body = (await request.json().catch(() => null)) as
		  | { status?: string; priority?: number; performed_by?: string }
		  | null;
  
		if (!body || (!body.status && body.priority === undefined)) {
		  return Response.json({ error: "Provide status and/or priority" }, { status: 400 });
		}
  
		const now = Date.now();
  
		await env.feedback_db
		  .prepare(
			`UPDATE feedback
			 SET status = COALESCE(?, status),
				 priority = COALESCE(?, priority),
				 updated_at = ?
			 WHERE id = ?`
		  )
		  .bind(body.status ?? null, body.priority ?? null, now, id)
		  .run();
  
		await env.feedback_db
		  .prepare(
			`INSERT INTO triage_log
			 (feedback_id, action_type, action_value, performed_by, performed_at)
			 VALUES (?, 'update', ?, ?, ?)`
		  )
		  .bind(id, JSON.stringify(body), body.performed_by ?? "system", now)
		  .run();
  
		return Response.json({ ok: true });
	  }
  
	  // Get feedback by id (GET /feedback/:id) incl AI + attachments_count
	  if (request.method === "GET" && /^\/feedback\/\d+$/.test(url.pathname)) {
		const feedbackId = Number(url.pathname.split("/")[2]);
  
		const feedback = await env.feedback_db
		  .prepare("SELECT * FROM feedback WHERE id = ?")
		  .bind(feedbackId)
		  .first<any>();
  
		if (!feedback) {
		  return Response.json({ error: "Feedback not found", feedback_id: feedbackId }, { status: 404 });
		}
  
		const aiAnalysis = await env.feedback_db
		  .prepare("SELECT * FROM ai_analysis WHERE feedback_id = ?")
		  .bind(feedbackId)
		  .first<any>();
  
		const countRow = await env.feedback_db
		  .prepare("SELECT COUNT(*) AS count FROM attachments WHERE feedback_id = ?")
		  .bind(feedbackId)
		  .first<any>();
  
		return Response.json({
		  feedback,
		  ai_analysis: aiAnalysis ?? null,
		  attachments_count: Number(countRow?.count ?? 0),
		});
	  }
  
	  // List feedback (GET /feedback) with optional AI filtering
	  // Supports: status, sentiment, category, min_priority, max_priority, limit, offset
	  if (url.pathname === "/feedback" && request.method === "GET") {
		const status = url.searchParams.get("status");
		const sentiment = url.searchParams.get("sentiment");
		const category = url.searchParams.get("category");
		const minPriority = url.searchParams.get("min_priority");
		const maxPriority = url.searchParams.get("max_priority");
		const limit = clamp(Number(url.searchParams.get("limit") ?? 20), 1, 100);
		const offset = Math.max(Number(url.searchParams.get("offset") ?? 0), 0);
  
		let query = `
		  SELECT
			f.*,
			a.summary AS ai_summary,
			a.sentiment AS ai_sentiment,
			a.category AS ai_category,
			a.suggested_priority AS ai_priority,
			a.confidence_score AS ai_confidence
		  FROM feedback f
		  LEFT JOIN ai_analysis a ON f.id = a.feedback_id
		  WHERE 1=1
		`;
  
		const params: any[] = [];
  
		if (status) {
		  query += " AND f.status = ?";
		  params.push(status);
		}
		if (sentiment) {
		  query += " AND a.sentiment = ?";
		  params.push(sentiment);
		}
		if (category) {
		  query += " AND a.category = ?";
		  params.push(category);
		}
		if (minPriority) {
		  query += " AND f.priority >= ?";
		  params.push(Number(minPriority));
		}
		if (maxPriority) {
		  query += " AND f.priority <= ?";
		  params.push(Number(maxPriority));
		}
  
		query += " ORDER BY f.created_at DESC LIMIT ? OFFSET ?";
		params.push(limit, offset);
  
		const list = await env.feedback_db.prepare(query).bind(...params).all();
  
		return Response.json({
		  results: list.results,
		  pagination: {
			limit,
			offset,
			returned: list.results.length,
		  },
		  filters_applied: {
			status: status ?? null,
			sentiment: sentiment ?? null,
			category: category ?? null,
			min_priority: minPriority ?? null,
			max_priority: maxPriority ?? null,
		  },
		});
	  }
  
	  return new Response("Not found", { status: 404 });
	},
  } satisfies ExportedHandler<Env>;