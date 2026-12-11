-- =============================================================================
-- TryVibe Atelier Stage 9A (P1) — Chatbot Session Governance & HITL Schema
-- Target Database: rag_vector_db (svc_rag) ONLY — transactionalDbConnections = 0
-- Idempotent DDL: preserves existing rag_documents, ai_telemetry_events,
-- ai_copilot_feedback tables and adds all 5 Stage 9A chatbot governance tables.
-- =============================================================================

-- 1. chat_sessions (Multi-Channel Sessions: STOREFRONT, ADMIN_MCP, PARTNER)
CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  session_code TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL CHECK (channel IN ('STOREFRONT', 'ADMIN_MCP', 'PARTNER')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN (
      'ACTIVE',
      'ESCALATED_TO_HUMAN',
      'AGENT_HANDLING',
      'RESOLVED',
      'FLAGGED_ABUSE',
      'ARCHIVED'
    )
  ),
  user_id TEXT,
  guest_session_id TEXT,
  actor_role TEXT NOT NULL DEFAULT 'GUEST_CUSTOMER',
  supplier_id TEXT,
  title TEXT NOT NULL DEFAULT 'Phiên trò chuyện mới',
  primary_intent TEXT,
  model_name TEXT,
  ai_muted BOOLEAN NOT NULL DEFAULT FALSE,
  assigned_agent_id TEXT,
  escalation_reason TEXT,
  min_confidence DOUBLE PRECISION,
  rag_hit_count INTEGER NOT NULL DEFAULT 0,
  rag_miss_count INTEGER NOT NULL DEFAULT 0,
  csat_up_count INTEGER NOT NULL DEFAULT 0,
  csat_down_count INTEGER NOT NULL DEFAULT 0,
  attributed_tryon_job_id TEXT,
  attributed_order_code TEXT,
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  anonymized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_channel_status_last_msg
  ON chat_sessions (channel, status, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_last_msg
  ON chat_sessions (user_id, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_guest_session
  ON chat_sessions (guest_session_id);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_agent_status
  ON chat_sessions (assigned_agent_id, status);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_supplier_last_msg
  ON chat_sessions (supplier_id, last_message_at DESC);

-- 2. chat_messages (Redacted Content + AES-256-GCM Encrypted PII Ref + RAG/HITL)
CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  seq_no INTEGER NOT NULL,
  sender_type TEXT NOT NULL CHECK (
    sender_type IN ('USER', 'AI_ASSISTANT', 'HUMAN_AGENT', 'SYSTEM')
  ),
  sender_id TEXT,
  content_redacted TEXT NOT NULL,
  content_encrypted_ref TEXT,
  pii_masked_types_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  intent_detected TEXT,
  confidence_score DOUBLE PRECISION,
  rag_citations_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  rag_status TEXT NOT NULL DEFAULT 'SKIPPED' CHECK (
    rag_status IN ('HIT', 'MISS', 'SKIPPED')
  ),
  product_cards_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  action_cards_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_name TEXT,
  latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  security_flags_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  trace_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, seq_no)
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session_seq
  ON chat_messages (session_id, seq_no ASC);

CREATE INDEX IF NOT EXISTS idx_chat_messages_trace_id
  ON chat_messages (trace_id);

CREATE INDEX IF NOT EXISTS idx_chat_messages_rag_status
  ON chat_messages (rag_status, created_at DESC);

-- 3. chat_tool_traces (MCP Tool Execution & HITL Decision Audit Trail)
CREATE TABLE IF NOT EXISTS chat_tool_traces (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
  trace_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_redacted_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_summary_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL CHECK (
    status IN ('SUCCESS', 'DENIED_RBAC', 'BLOCKED_GUARDRAIL', 'ERROR')
  ),
  latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  hitl_required BOOLEAN NOT NULL DEFAULT FALSE,
  hitl_status TEXT NOT NULL DEFAULT 'NONE' CHECK (
    hitl_status IN ('NONE', 'PENDING', 'APPROVED', 'REJECTED')
  ),
  hitl_target_ref TEXT,
  hitl_decided_by TEXT,
  hitl_audit_log_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_tool_traces_session
  ON chat_tool_traces (session_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_chat_tool_traces_message
  ON chat_tool_traces (message_id);

CREATE INDEX IF NOT EXISTS idx_chat_tool_traces_trace_id
  ON chat_tool_traces (trace_id);

CREATE INDEX IF NOT EXISTS idx_chat_tool_traces_hitl
  ON chat_tool_traces (hitl_required, hitl_status);

-- 4. chat_handover_events (Human Handover & Escalation Timeline)
CREATE TABLE IF NOT EXISTS chat_handover_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'USER_REQUESTED',
      'AUTO_LOW_CONFIDENCE',
      'AUTO_FRUSTRATION_RMA',
      'AGENT_CLAIMED',
      'AGENT_TRANSFERRED',
      'RELEASED_TO_AI',
      'SESSION_RESOLVED',
      'FORCE_CLOSED'
    )
  ),
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  reason TEXT,
  trigger_confidence DOUBLE PRECISION,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_handover_events_session
  ON chat_handover_events (session_id, created_at ASC);

-- 5. chat_feedback_annotations (Customer CSAT, Admin CSAT, QA Annotations & Promote-to-RAG)
CREATE TABLE IF NOT EXISTS chat_feedback_annotations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (
    source IN ('CUSTOMER_CSAT', 'ADMIN_COPILOT_CSAT', 'QA_ANNOTATION')
  ),
  rating TEXT CHECK (rating IS NULL OR rating IN ('UP', 'DOWN')),
  quality_label TEXT CHECK (
    quality_label IS NULL
    OR quality_label IN (
      'CHINH_XAC',
      'AO_GIAC',
      'THIEU_TRI_THUC_RAG',
      'SAI_CHINH_SACH'
    )
  ),
  reviewer_id TEXT,
  note TEXT,
  suggested_answer TEXT,
  promoted_rag_doc_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_feedback_annotations_session
  ON chat_feedback_annotations (session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_feedback_annotations_message
  ON chat_feedback_annotations (message_id);

CREATE INDEX IF NOT EXISTS idx_chat_feedback_annotations_quality
  ON chat_feedback_annotations (quality_label, created_at DESC);

-- Stage 9A B14 Forensics Columns on ai_telemetry_events (Idempotent Additive)
ALTER TABLE ai_telemetry_events ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE ai_telemetry_events ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE ai_telemetry_events ADD COLUMN IF NOT EXISTS blocked_layer TEXT;
ALTER TABLE ai_telemetry_events ADD COLUMN IF NOT EXISTS matched_rules_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE ai_telemetry_events ADD COLUMN IF NOT EXISTS prompt_redacted TEXT;
ALTER TABLE ai_telemetry_events ADD COLUMN IF NOT EXISTS metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS idx_ai_telemetry_events_session_id
  ON ai_telemetry_events (session_id);
CREATE INDEX IF NOT EXISTS idx_ai_telemetry_events_status_created
  ON ai_telemetry_events (status, created_at DESC);
