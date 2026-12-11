-- Team battle: team assignment, votes and final scores.
ALTER TABLE games ADD COLUMN team_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE game_players ADD COLUMN team_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE game_entries ADD COLUMN team_index INTEGER NOT NULL DEFAULT 0;

-- Final standing of each team (multi-team games only).
CREATE TABLE game_teams (
  completion_id TEXT NOT NULL REFERENCES games (completion_id),
  team_index INTEGER NOT NULL,
  score INTEGER NOT NULL,
  team_rank INTEGER NOT NULL,
  PRIMARY KEY (completion_id, team_index)
);

-- Judgments: each player says whether each chain of another team "got through".
CREATE TABLE game_votes (
  completion_id TEXT NOT NULL REFERENCES games (completion_id),
  voter_id TEXT NOT NULL,
  chain_index INTEGER NOT NULL,
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  PRIMARY KEY (completion_id, voter_id, chain_index)
);
CREATE INDEX game_votes_chain ON game_votes (completion_id, chain_index);
