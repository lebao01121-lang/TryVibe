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
      'WAITING_EVIDENCE',
      'ESCALATED_TO_HUMAN',
      'AGENT_HANDLING',
      'AUTO_RESOLVED',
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
      'AUTO_MAX_TURNS_UNRESOLVED',
      'AUTO_HIGH_VALUE_ORDER',
      'AUTO_ERP_DISCREPANCY_CONFIRMED',
      'AUTO_RESOLVED_BY_AI',
      'EVIDENCE_REQUESTED',
      'COMPENSATION_EXECUTED',
      'AGENT_CLAIMED',
      'AGENT_TRANSFERRED',
      'RELEASED_TO_AI',
      'SESSION_RESOLVED',
      'FORCE_CLOSED',
      'AUTO_ASSIGNED_ROUND_ROBIN',
      'EVIDENCE_REMINDER_SENT',
      'AUTO_CLOSED_INACTIVE',
      'SLA_WARNING_TRIGGERED',
      'ABUSE_SESSION_LOCKED',
      'AUTO_ASSIGNED_DIRECT_PUSH',
      'AUTO_REASSIGNED_SLA_TIMEOUT'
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

-- Stage 9A B14 Base Telemetry & Feedback Tables + Forensics Columns (100% Idempotent Standalone)
CREATE TABLE IF NOT EXISTS ai_telemetry_events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  role TEXT NOT NULL DEFAULT 'UNKNOWN',
  model TEXT NOT NULL DEFAULT 'unknown',
  tier INTEGER NOT NULL DEFAULT 0,
  latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  tokens_per_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'SUCCESS',
  tool_name TEXT,
  prompt_eval_count INTEGER NOT NULL DEFAULT 0,
  eval_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_telemetry_events_created_at
  ON ai_telemetry_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_telemetry_events_trace_id
  ON ai_telemetry_events (trace_id);

CREATE TABLE IF NOT EXISTS ai_copilot_feedback (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  session_id TEXT,
  portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  actor_role TEXT NOT NULL DEFAULT 'UNKNOWN',
  role TEXT NOT NULL DEFAULT 'UNKNOWN',
  user_id TEXT NOT NULL DEFAULT 'anonymous',
  rating TEXT NOT NULL CHECK (rating IN ('UP', 'DOWN')),
  reason TEXT,
  prompt_text TEXT,
  response_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_copilot_feedback_created_at
  ON ai_copilot_feedback (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_copilot_feedback_trace_id
  ON ai_copilot_feedback (trace_id);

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

-- =============================================================================
-- SafeCSKH Copilot Phase 3A: One-Way Handover Lock, Auto Summary Card,
-- Per-Session DEK Crypto-Shredding & Receipt Forensics Attachments
-- Target Database: rag_vector_db (PG16 + PGlite compatible, idempotent)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS handover_locked_one_way BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS handover_lock_reason TEXT;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS handover_summary_jsonb JSONB;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS dek_shredded_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS chat_session_deks (
  session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
  wrapped_dek TEXT,
  key_version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SHREDDED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  shredded_at TIMESTAMPTZ,
  shredded_by TEXT,
  shred_reason TEXT
);

CREATE TABLE IF NOT EXISTS chat_receipt_attachments (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
  attachment_type TEXT NOT NULL CHECK (attachment_type IN ('BANK_RECEIPT', 'DAMAGE_PROOF', 'AUTO')),
  order_code TEXT,
  minio_bucket TEXT NOT NULL,
  minio_object_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INT NOT NULL,
  phash_hex VARCHAR(16) NOT NULL,
  duplicate_of_attachment_id TEXT REFERENCES chat_receipt_attachments(id) ON DELETE SET NULL,
  phash_hamming_distance SMALLINT,
  exif_suspicious BOOLEAN NOT NULL DEFAULT FALSE,
  exif_flags_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  ocr_mode TEXT NOT NULL DEFAULT 'SKIPPED',
  ocr_extracted_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  redacted_box_count INT NOT NULL DEFAULT 0,
  expected_amount_vnd BIGINT,
  amount_discrepancy_vnd BIGINT,
  forensics_verdict TEXT NOT NULL DEFAULT 'CLEAN',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_receipt_attachments_session_created
  ON chat_receipt_attachments (session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_receipt_attachments_phash_bank_receipt
  ON chat_receipt_attachments (phash_hex)
  WHERE attachment_type = 'BANK_RECEIPT';

CREATE INDEX IF NOT EXISTS idx_chat_receipt_attachments_order_code
  ON chat_receipt_attachments (order_code)
  WHERE order_code IS NOT NULL;

-- =============================================================================
-- SafeCSKH Complaint Triage v2: Anti-Overload 3-Branch Funnel, Priority+SLA
-- FIFO Queue, 3-Rule Escape Hatch, Compensation Tracking & Image Quality Gate
-- Target Database: rag_vector_db (PG16 + PGlite compatible, 100% idempotent)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS priority_tier TEXT NOT NULL DEFAULT 'LOW';
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS priority_score INTEGER NOT NULL DEFAULT 10;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS sla_due_at TIMESTAMPTZ;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS first_agent_reply_at TIMESTAMPTZ;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS consecutive_unresolved_turns INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS order_total_vnd BIGINT;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS complaint_category TEXT;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS compensation_result_jsonb JSONB;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS evidence_requested_at TIMESTAMPTZ;

ALTER TABLE chat_sessions DROP CONSTRAINT IF EXISTS chat_sessions_status_check;
ALTER TABLE chat_sessions ADD CONSTRAINT chat_sessions_status_check CHECK (
  status IN (
    'ACTIVE',
    'WAITING_EVIDENCE',
    'ESCALATED_TO_HUMAN',
    'AGENT_HANDLING',
    'AUTO_RESOLVED',
    'RESOLVED',
    'FLAGGED_ABUSE',
    'ARCHIVED'
  )
);

ALTER TABLE chat_handover_events DROP CONSTRAINT IF EXISTS chat_handover_events_event_type_check;
ALTER TABLE chat_handover_events ADD CONSTRAINT chat_handover_events_event_type_check CHECK (
  event_type IN (
    'USER_REQUESTED',
    'AUTO_LOW_CONFIDENCE',
    'AUTO_FRUSTRATION_RMA',
    'AUTO_MAX_TURNS_UNRESOLVED',
    'AUTO_HIGH_VALUE_ORDER',
    'AUTO_ERP_DISCREPANCY_CONFIRMED',
    'AUTO_RESOLVED_BY_AI',
    'EVIDENCE_REQUESTED',
    'COMPENSATION_EXECUTED',
    'AGENT_CLAIMED',
    'AGENT_TRANSFERRED',
    'RELEASED_TO_AI',
    'SESSION_RESOLVED',
    'FORCE_CLOSED',
    'AUTO_ASSIGNED_ROUND_ROBIN',
    'EVIDENCE_REMINDER_SENT',
    'AUTO_CLOSED_INACTIVE',
    'SLA_WARNING_TRIGGERED',
    'ABUSE_SESSION_LOCKED',
    'AUTO_ASSIGNED_DIRECT_PUSH',
    'AUTO_REASSIGNED_SLA_TIMEOUT'
  )
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_queue_priority
  ON chat_sessions (status, priority_score DESC, sla_due_at ASC, escalated_at ASC);

ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS quality_issue TEXT;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS quality_score DOUBLE PRECISION;

CREATE INDEX IF NOT EXISTS idx_chat_receipt_attachments_phash_all
  ON chat_receipt_attachments (attachment_type, phash_hex);

-- =============================================================================
-- SafeCSKH P2.7: Agent Workload Balancing (WIP Cap / Round-Robin / Claim-Next)
-- & Distributed Timeout / SLA Warning Lifecycle Scheduler
-- Target Database: rag_vector_db (PG16 + PGlite compatible, 100% idempotent)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS assigned_agent_name TEXT;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS evidence_reminder_sent_at TIMESTAMPTZ;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS sla_warning_sent_at TIMESTAMPTZ;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_ai_confidence NUMERIC(4,3);
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS auto_assigned_by_round_robin BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_chat_sessions_lifecycle_timeouts
  ON chat_sessions (status, evidence_requested_at, last_message_at, sla_due_at);

-- =============================================================================
-- SafeCSKH Receipt Semantic Classification & Extraction (Giai đoạn 1 / 4)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, 100% idempotent)
-- =============================================================================
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS receipt_extraction_jsonb JSONB;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS erp_receipt_cross_check_jsonb JSONB;

-- =============================================================================
-- SafeCSKH Receipt ERP Cross-Check & Progressive Abuse Persistence (Giai đoạn 2 / 4)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, 100% idempotent)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS erp_receipt_cross_check_jsonb JSONB;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS abuse_strike_snapshot_jsonb JSONB;

-- =============================================================================
-- SafeCSKH Receipt Clarification 4-Branch FSM & Abuse State (Giai đoạn 3 / 4)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, 100% idempotent)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS evidence_clarification_turns INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS receipt_verification_outcome VARCHAR(64) NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS abuse_restriction_level VARCHAR(32) NOT NULL DEFAULT 'NONE';
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS abuse_cooldown_until TIMESTAMPTZ NULL;

-- =============================================================================
-- SafeCSKH Visual PII Redaction, Purchase Proof Verification & Smart Handover
-- Target Database: rag_vector_db (PG16 + PGlite compatible, 100% idempotent)
-- =============================================================================
ALTER TABLE chat_receipt_attachments DROP CONSTRAINT IF EXISTS chat_receipt_attachments_attachment_type_check;
ALTER TABLE chat_receipt_attachments ADD CONSTRAINT chat_receipt_attachments_attachment_type_check CHECK (
  attachment_type IN ('BANK_RECEIPT', 'DAMAGE_PROOF', 'AUTO')
);

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS attachments_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS verified_order_context_jsonb JSONB NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS handover_intent_trigger VARCHAR(64) NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS customer_can_resume_ai BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS image_category VARCHAR(48) NULL;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS pii_redacted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS redacted_regions_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS detected_rotation_deg SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS verified_order_context_json JSONB NULL;

-- =============================================================================
-- DB-First Customer Order Legitimacy Engine (Idempotent Additive)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, 100% idempotent)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS customer_order_profile_jsonb JSONB NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS legitimacy_verdict VARCHAR(48) NULL;
CREATE INDEX IF NOT EXISTS idx_chat_sessions_legitimacy_verdict
  ON chat_sessions (legitimacy_verdict)
  WHERE legitimacy_verdict IS NOT NULL;

-- =============================================================================
-- Stage 3 Dual-Tier Order Proof Storage & Reconciliation Metadata (Idempotent)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS original_private_object_key TEXT NULL;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS original_private_bucket VARCHAR(64) NULL;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS redacted_url TEXT NULL;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS view_level VARCHAR(48) NULL;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS is_incomplete_or_cropped BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS redacted_fields_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS reconciliation_diff_vnd BIGINT NULL;
ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS badge_label_vi TEXT NULL;

-- =============================================================================
-- In-Thread Agent Whisper AI Assist (@TryVibe AI) Visibility Isolation (Idempotent)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS visibility VARCHAR(24) NOT NULL DEFAULT 'PUBLIC';
ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_visibility_check;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_visibility_check CHECK (
  visibility IN ('PUBLIC', 'INTERNAL_WHISPER')
);
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS whisper_metadata_jsonb JSONB NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_session_visibility_created
  ON chat_messages (session_id, visibility, created_at);

-- =============================================================================
-- CSKH Completed Tab, Instant Resolve & Unread Message Badges (Idempotent)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS unread_staff_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS awaiting_staff_reply BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_customer_message_at TIMESTAMPTZ NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_staff_read_at TIMESTAMPTZ NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS resolved_by_user_id VARCHAR(64) NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS resolved_by_role VARCHAR(32) NULL;

CREATE INDEX IF NOT EXISTS idx_chat_sessions_status_unread_updated
  ON chat_sessions (status, unread_staff_count DESC, updated_at DESC);

-- Idempotent backfill: archive & clear stale pending receipt_verification_outcome on already closed/resolved sessions
UPDATE chat_sessions
SET handover_summary_jsonb = CASE
      WHEN handover_summary_jsonb IS NULL THEN jsonb_build_object(
        'resolvedArchivedFlags',
        jsonb_build_object(
          'receiptVerificationOutcome', receipt_verification_outcome,
          'archivedAt', COALESCE(resolved_at, closed_at, updated_at, NOW())
        )
      )
      ELSE handover_summary_jsonb || jsonb_build_object(
        'resolvedArchivedFlags',
        jsonb_build_object(
          'receiptVerificationOutcome', receipt_verification_outcome,
          'archivedAt', COALESCE(resolved_at, closed_at, updated_at, NOW())
        )
      )
    END,
    receipt_verification_outcome = NULL
WHERE status IN ('RESOLVED', 'AUTO_RESOLVED', 'FLAGGED_ABUSE', 'ARCHIVED')
  AND receipt_verification_outcome IN (
    'MANUAL_VERIFY_NEEDED',
    'MANUAL_RECONCILIATION_REQUIRED',
    'AMOUNT_DISCREPANCY_REVIEW',
    'CLARIFICATION_IN_PROGRESS',
    'MISSING_ORDER_REF'
  );

-- Idempotent backfill: sync resolved_at, resolved_by_role, unread_staff_count = 0 & awaiting_staff_reply = FALSE
UPDATE chat_sessions
SET unread_staff_count = 0,
    awaiting_staff_reply = FALSE,
    resolved_at = CASE
      WHEN status IN ('RESOLVED', 'AUTO_RESOLVED') THEN COALESCE(resolved_at, closed_at, updated_at)
      ELSE resolved_at
    END,
    resolved_by_role = CASE
      WHEN status = 'AUTO_RESOLVED' THEN COALESCE(resolved_by_role, 'SYSTEM_AI')
      WHEN status = 'RESOLVED' THEN COALESCE(resolved_by_role, 'ORDER_STAFF')
      ELSE resolved_by_role
    END
WHERE status IN ('RESOLVED', 'AUTO_RESOLVED', 'FLAGGED_ABUSE', 'ARCHIVED')
  AND (
    unread_staff_count <> 0
    OR awaiting_staff_reply = TRUE
    OR (status IN ('RESOLVED', 'AUTO_RESOLVED') AND (resolved_at IS NULL OR resolved_by_role IS NULL))
  );

-- =============================================================================
-- Zero-Plaintext Chat Storage Encryption-at-Rest (AES-256-GCM + Per-Session HKDF Salt),
-- Tamper-Evident SHA-256 Hash Chain & Blind-Index Search (Idempotent)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS session_key_salt VARCHAR(128) NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS encryption_version SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS crypto_shredded_at TIMESTAMPTZ NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_message_preview TEXT NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS last_message_preview_enc TEXT NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS title_enc TEXT NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS session_blind_hashes TEXT[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS idx_chat_sessions_blind_hashes
  ON chat_sessions USING GIN (session_blind_hashes);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_encryption_version
  ON chat_sessions (encryption_version)
  WHERE crypto_shredded_at IS NULL;

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS encryption_version SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS content_enc TEXT NULL;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS whisper_metadata_enc TEXT NULL;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS prev_integrity_hash VARCHAR(64) NULL;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS integrity_hash VARCHAR(64) NULL;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS search_blind_hashes TEXT[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS idx_chat_messages_blind_hashes
  ON chat_messages USING GIN (search_blind_hashes);

-- =============================================================================
-- Clean Chat Canvas & Zero-Click CSKH Auto-Dispatch (Stage 2: chat_staff_presence,
-- DirectStaffAutoAssigner, Queue Auto-Drain & 180s Unread SLA Auto-Reassign)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
CREATE TABLE IF NOT EXISTS chat_staff_presence (
  staff_user_id VARCHAR(64) PRIMARY KEY,
  staff_display_name VARCHAR(160) NOT NULL DEFAULT '',
  staff_role VARCHAR(32) NOT NULL DEFAULT 'ORDER_STAFF',
  channel_scope VARCHAR(32) NOT NULL DEFAULT 'STOREFRONT_ONLY',
  is_accepting_chats BOOLEAN NOT NULL DEFAULT TRUE,
  presence_status VARCHAR(24) NOT NULL DEFAULT 'ONLINE',
  active_socket_count INTEGER NOT NULL DEFAULT 0,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_assigned_at TIMESTAMPTZ NULL,
  max_concurrent_sessions INTEGER NOT NULL DEFAULT 5,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_staff_presence_eligible
  ON chat_staff_presence (is_accepting_chats, presence_status, last_assigned_at ASC);

ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS dispatch_mode VARCHAR(32) NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS auto_assigned_at TIMESTAMPTZ NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS sla_reassign_count SMALLINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_chat_sessions_auto_assign_sla
  ON chat_sessions (status, dispatch_mode, auto_assigned_at)
  WHERE status = 'AGENT_HANDLING';

ALTER TABLE chat_handover_events DROP CONSTRAINT IF EXISTS chat_handover_events_event_type_check;
ALTER TABLE chat_handover_events ADD CONSTRAINT chat_handover_events_event_type_check CHECK (
  event_type IN (
    'USER_REQUESTED',
    'AUTO_LOW_CONFIDENCE',
    'AUTO_FRUSTRATION_RMA',
    'AUTO_MAX_TURNS_UNRESOLVED',
    'AUTO_HIGH_VALUE_ORDER',
    'AUTO_ERP_DISCREPANCY_CONFIRMED',
    'AUTO_RESOLVED_BY_AI',
    'EVIDENCE_REQUESTED',
    'COMPENSATION_EXECUTED',
    'AGENT_CLAIMED',
    'AGENT_TRANSFERRED',
    'RELEASED_TO_AI',
    'SESSION_RESOLVED',
    'FORCE_CLOSED',
    'AUTO_ASSIGNED_ROUND_ROBIN',
    'EVIDENCE_REMINDER_SENT',
    'AUTO_CLOSED_INACTIVE',
    'SLA_WARNING_TRIGGERED',
    'ABUSE_SESSION_LOCKED',
    'AUTO_ASSIGNED_DIRECT_PUSH',
    'AUTO_REASSIGNED_SLA_TIMEOUT'
  )
);

-- =============================================================================
-- Admin AI Copilot BI Inline Charts, Grounding Status & 100% HITL Proposals
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS chart_payload_jsonb JSONB NULL;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS grounding_status VARCHAR(32) NULL;

CREATE TABLE IF NOT EXISTS admin_ai_proposals (
  id TEXT PRIMARY KEY,
  proposal_code TEXT NOT NULL UNIQUE,
  session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
  message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
  proposal_type TEXT NOT NULL CHECK (
    proposal_type IN (
      'RESTOCK_PO',
      'STOCK_TRANSFER',
      'PROMOTION_CLEARANCE',
      'RMA_REFUND_RESOLUTION',
      'CATALOG_OR_RAG_GOVERNANCE'
    )
  ),
  proposed_by_tool TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_ADMIN_APPROVAL' CHECK (
    status IN (
      'PENDING_ADMIN_APPROVAL',
      'APPROVED_EXECUTED',
      'REJECTED_BY_ADMIN',
      'EXPIRED'
    )
  ),
  requires_2fa BOOLEAN NOT NULL DEFAULT TRUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  impact_simulation_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  editable_params_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  execution_payload_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  approve_endpoint TEXT NOT NULL,
  reject_endpoint TEXT NOT NULL,
  created_by_user_id TEXT,
  approved_by_user_id TEXT,
  approved_by_role TEXT,
  approved_at TIMESTAMPTZ NULL,
  rejected_by_user_id TEXT,
  rejected_at TIMESTAMPTZ NULL,
  rejection_reason TEXT NULL,
  executed_entity_type TEXT NULL,
  executed_entity_id TEXT NULL,
  executed_entity_code TEXT NULL,
  audit_log_id TEXT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_ai_proposals_session_created
  ON admin_ai_proposals (session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_ai_proposals_message_id
  ON admin_ai_proposals (message_id);

CREATE INDEX IF NOT EXISTS idx_admin_ai_proposals_status_created
  ON admin_ai_proposals (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_ai_proposals_type_status
  ON admin_ai_proposals (proposal_type, status, created_at DESC);

-- =============================================================================
-- Stage U1 (Phase B1): Unified Omnichannel CSKH Hub Foundation (CHK-01, CHK-02, CHK-04)
-- 1) chat_sessions Omnichannel Platform, External Thread/Order, 24h Window & Risk Columns
-- 2) channel_customer_identities Zero-PII Cross-Channel Blind-Index Identity Table
-- 3) chat_receipt_attachments 8-Band LSH pHash GIN Index & Idempotent Backfill
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS source_platform VARCHAR(32) NOT NULL DEFAULT 'WEB_STOREFRONT';
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS external_thread_id VARCHAR(128) NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS external_order_sn VARCHAR(64) NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS reply_window_expires_at TIMESTAMPTZ NULL;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS frustration_score SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS frustration_level VARCHAR(32) NOT NULL DEFAULT 'CALM';
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS fraud_cluster_risk VARCHAR(32) NOT NULL DEFAULT 'NONE';

ALTER TABLE chat_sessions DROP CONSTRAINT IF EXISTS chat_sessions_source_platform_check;
ALTER TABLE chat_sessions ADD CONSTRAINT chat_sessions_source_platform_check CHECK (
  source_platform IN (
    'WEB_STOREFRONT',
    'TIKTOK_SHOP',
    'SHOPEE_SHOP',
    'ZALO_OA',
    'FACEBOOK_MESSENGER'
  )
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_source_platform_status_last_msg
  ON chat_sessions (source_platform, status, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_platform_ext_thread
  ON chat_sessions (source_platform, external_thread_id)
  WHERE external_thread_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chat_sessions_external_order_sn
  ON chat_sessions (external_order_sn)
  WHERE external_order_sn IS NOT NULL;

CREATE TABLE IF NOT EXISTS channel_customer_identities (
  id TEXT PRIMARY KEY,
  source_platform VARCHAR(32) NOT NULL CHECK (
    source_platform IN (
      'WEB_STOREFRONT',
      'TIKTOK_SHOP',
      'SHOPEE_SHOP',
      'ZALO_OA',
      'FACEBOOK_MESSENGER'
    )
  ),
  external_sender_hash VARCHAR(64) NOT NULL,
  sender_display_name_enc TEXT NULL,
  identity_blind_hashes TEXT[] NOT NULL DEFAULT '{}',
  linked_user_id TEXT NULL,
  session_count INTEGER NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_platform, external_sender_hash)
);

CREATE INDEX IF NOT EXISTS idx_channel_customer_identities_blind_gin
  ON channel_customer_identities USING GIN (identity_blind_hashes)
  WITH (fastupdate = off);

CREATE INDEX IF NOT EXISTS idx_channel_customer_identities_linked_user
  ON channel_customer_identities (linked_user_id)
  WHERE linked_user_id IS NOT NULL;

ALTER TABLE chat_receipt_attachments ADD COLUMN IF NOT EXISTS phash_lsh_bands TEXT[] NOT NULL DEFAULT '{}';

UPDATE chat_receipt_attachments
SET phash_lsh_bands = ARRAY[
  'b0:' || lower(substr(phash_hex, 1, 2)),
  'b1:' || lower(substr(phash_hex, 3, 2)),
  'b2:' || lower(substr(phash_hex, 5, 2)),
  'b3:' || lower(substr(phash_hex, 7, 2)),
  'b4:' || lower(substr(phash_hex, 9, 2)),
  'b5:' || lower(substr(phash_hex, 11, 2)),
  'b6:' || lower(substr(phash_hex, 13, 2)),
  'b7:' || lower(substr(phash_hex, 15, 2))
]
WHERE COALESCE(cardinality(phash_lsh_bands), 0) = 0
  AND phash_hex ~ '^[0-9a-fA-F]{16}$';

CREATE INDEX IF NOT EXISTS idx_chat_receipt_phash_lsh_gin
  ON chat_receipt_attachments USING GIN (phash_lsh_bands)
  WITH (fastupdate = off);

-- =============================================================================
-- Stage U4 (Phase B4): Cryptographically Sealed HMAC-SHA256 Dispute Evidence Dossiers (CHK-16)
-- Target Database: rag_vector_db (PG16 + PGlite compatible, transactionalDbConnections = 0)
-- =============================================================================
CREATE TABLE IF NOT EXISTS chat_dispute_dossiers (
  id TEXT PRIMARY KEY,
  dossier_code VARCHAR(64) NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  source_platform VARCHAR(32) NOT NULL DEFAULT 'WEB_STOREFRONT',
  order_code VARCHAR(64) NULL,
  external_order_sn VARCHAR(96) NULL,
  chain_valid BOOLEAN NOT NULL DEFAULT TRUE,
  chain_head_hash VARCHAR(128) NULL,
  payload_sha256 VARCHAR(64) NOT NULL,
  hmac_signature_hex VARCHAR(64) NOT NULL,
  dossier_jsonb JSONB NOT NULL,
  generated_by_user_id VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_dispute_dossiers_session_created
  ON chat_dispute_dossiers (session_id, created_at DESC);
