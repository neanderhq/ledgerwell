CREATE TABLE public_auth_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  minute timestamptz NOT NULL DEFAULT '-infinity',
  total integer NOT NULL DEFAULT 0,
  clients jsonb NOT NULL DEFAULT '{}'
);

INSERT INTO public_auth_budget DEFAULT VALUES;
