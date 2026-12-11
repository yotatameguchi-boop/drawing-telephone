-- Drawings are stored in D1 as validated stroke data (JSON) and rendered to
-- SVG on request, so the app runs without R2 or Queues.
ALTER TABLE game_entries ADD COLUMN drawing TEXT;
