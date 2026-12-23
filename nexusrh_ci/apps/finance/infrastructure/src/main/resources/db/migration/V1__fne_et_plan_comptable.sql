-- Schéma « finance », propriété exclusive de ce service. Les schémas des clients
-- (tenant_*) ne sont jamais lus ici ; « platform » l'est en lecture seule, sauf
-- l'ajout d'alertes dans platform.billing_alerts.
CREATE TABLE fne_platform (
  environment     varchar(12) PRIMARY KEY CHECK (environment IN ('TEST','PRODUCTION')),
  url             text,
  api_key_enc     text,
  point_of_sale   varchar(120),
  establishment   varchar(160),
  payment_method  varchar(12) NOT NULL DEFAULT 'TRANSFER' CHECK (payment_method IN ('TRANSFER','DEFERRED')),
  enabled         boolean NOT NULL DEFAULT false,
  activated_at    timestamptz,
  sticker_balance int,
  sticker_warning boolean NOT NULL DEFAULT false,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fne_certification (
  document_id      uuid PRIMARY KEY,
  status           varchar(16) NOT NULL CHECK (status IN ('NOT_REQUIRED','PENDING','BLOCKED','SENDING','CERTIFIED','REJECTED','UNKNOWN')),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz,
  error_code       varchar(60),
  error_detail     text,
  reference        varchar(60) UNIQUE,
  verification_url text,
  fne_invoice_id   varchar(80),
  fne_item_ids     jsonb NOT NULL DEFAULT '[]',
  certified_amount bigint,
  sticker_balance  int,
  sticker_warning  boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL,
  CHECK (status <> 'CERTIFIED' OR (reference IS NOT NULL AND verification_url IS NOT NULL))
);
CREATE INDEX fne_certification_due_idx ON fne_certification (next_attempt_at) WHERE status IN ('PENDING','BLOCKED');

CREATE TABLE fne_specimen (
  id               uuid PRIMARY KEY,
  kind             varchar(12) NOT NULL,
  number           varchar(40) NOT NULL,
  credit_of        uuid,
  label            text NOT NULL,
  amount_fcfa      bigint NOT NULL,
  error_code       varchar(60),
  error_detail     text,
  reference        varchar(60),
  verification_url text,
  fne_invoice_id   varchar(80),
  fne_item_ids     jsonb NOT NULL DEFAULT '[]',
  certified_amount bigint,
  sticker_balance  int,
  sticker_warning  boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL
);

CREATE TABLE account_plan (
  scope      varchar(40) PRIMARY KEY,
  accounts   jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
