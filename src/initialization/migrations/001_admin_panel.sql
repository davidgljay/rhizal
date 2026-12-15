-- Admin panel: sign-in codes, sessions, audit log, script versions, announcement
-- tracking and announcement opt-out. Safe to run more than once.

-- announcements.id was wrongly a foreign key to memberships.id, which made every insert fail.
ALTER TABLE public.announcements DROP CONSTRAINT IF EXISTS announcements_id_fkey;
ALTER TABLE public.announcements ALTER COLUMN author_id DROP NOT NULL;
DO $$ BEGIN
    ALTER TABLE public.announcements ADD CONSTRAINT announcements_author_id_fkey
        FOREIGN KEY (author_id) REFERENCES public.memberships(id) ON UPDATE CASCADE ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE public.announcements
    ADD COLUMN IF NOT EXISTS audience jsonb NOT NULL DEFAULT '{"kind":"everyone"}'::jsonb,
    ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'sent',
    ADD COLUMN IF NOT EXISTS scheduled_for timestamp with time zone,
    ADD COLUMN IF NOT EXISTS started_at timestamp with time zone,
    ADD COLUMN IF NOT EXISTS finished_at timestamp with time zone,
    ADD COLUMN IF NOT EXISTS total integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS sent_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS failed_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'signal';
CREATE INDEX IF NOT EXISTS announcements_community_created_idx ON public.announcements (community_id, created_at DESC);
CREATE INDEX IF NOT EXISTS announcements_scheduled_idx ON public.announcements (status, scheduled_for);

ALTER TABLE public.memberships
    ADD COLUMN IF NOT EXISTS opted_out_announcements boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.panel_login_codes (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    membership_id uuid NOT NULL REFERENCES public.memberships(id) ON UPDATE CASCADE ON DELETE CASCADE,
    community_id uuid NOT NULL REFERENCES public.communities(id) ON UPDATE CASCADE ON DELETE CASCADE,
    code_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone
);
COMMENT ON TABLE public.panel_login_codes IS 'One-time admin panel sign-in codes; only an HMAC of each code is stored';
CREATE INDEX IF NOT EXISTS panel_login_codes_hash_idx ON public.panel_login_codes (code_hash);

CREATE TABLE IF NOT EXISTS public.panel_sessions (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    membership_id uuid NOT NULL REFERENCES public.memberships(id) ON UPDATE CASCADE ON DELETE CASCADE,
    community_id uuid NOT NULL REFERENCES public.communities(id) ON UPDATE CASCADE ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE,
    user_agent text,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone
);
COMMENT ON TABLE public.panel_sessions IS 'Admin panel sessions; only a hash of each session token is stored';

CREATE TABLE IF NOT EXISTS public.audit_events (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    community_id uuid NOT NULL REFERENCES public.communities(id) ON UPDATE CASCADE ON DELETE CASCADE,
    actor_membership_id uuid REFERENCES public.memberships(id) ON UPDATE CASCADE ON DELETE SET NULL,
    actor_name text,
    action text NOT NULL,
    target_type text,
    target_id uuid,
    target_label text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb
);
COMMENT ON TABLE public.audit_events IS 'Append-only log of admin panel activity. Holds ids and labels, never message bodies.';
CREATE INDEX IF NOT EXISTS audit_events_community_created_idx ON public.audit_events (community_id, created_at DESC);

-- The audit log is append-only. The one change allowed is scrubbing a person out of it when
-- their data is erased: the actor link goes (ON DELETE SET NULL) and names become "Erased member".
CREATE OR REPLACE FUNCTION public.audit_events_append_only() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.id = OLD.id AND NEW.created_at = OLD.created_at AND NEW.community_id = OLD.community_id
        AND NEW.action = OLD.action AND NEW.details = OLD.details
        AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
        AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
        AND (NEW.actor_membership_id IS NOT DISTINCT FROM OLD.actor_membership_id OR NEW.actor_membership_id IS NULL)
        AND (NEW.actor_name IS NOT DISTINCT FROM OLD.actor_name OR NEW.actor_name = 'Erased member')
        AND (NEW.target_label IS NOT DISTINCT FROM OLD.target_label OR NEW.target_label = 'Erased member')
    THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'audit_events is append-only';
END;
$$;
DROP TRIGGER IF EXISTS audit_events_no_update ON public.audit_events;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON public.audit_events
    FOR EACH ROW EXECUTE FUNCTION public.audit_events_append_only();

CREATE TABLE IF NOT EXISTS public.script_versions (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    script_id uuid NOT NULL REFERENCES public.scripts(id) ON UPDATE CASCADE ON DELETE CASCADE,
    community_id uuid NOT NULL REFERENCES public.communities(id) ON UPDATE CASCADE ON DELETE CASCADE,
    version integer NOT NULL,
    script_json text NOT NULL,
    author_membership_id uuid REFERENCES public.memberships(id) ON UPDATE CASCADE ON DELETE SET NULL,
    author_name text,
    source text NOT NULL DEFAULT 'panel',
    note text,
    UNIQUE (script_id, version)
);
COMMENT ON TABLE public.script_versions IS 'Every published version of a script, newest highest';
