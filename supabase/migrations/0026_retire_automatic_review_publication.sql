-- Retire automated review publication without deleting existing messages.
-- Deploy the inert process-review-queue Edge Function before restoring a
-- paused project, if supported. Never restore solely to run this migration
-- while an older, active worker can still post queued replies.
DROP TRIGGER IF EXISTS trg_enqueue_5star_review ON public.game_reviews;

CREATE OR REPLACE FUNCTION public.trigger_process_review_queue()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.trigger_process_review_queue() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_process_review_queue() TO service_role;

SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'process-5star-reviews-queue'
  AND command = 'SELECT public.trigger_process_review_queue();';
