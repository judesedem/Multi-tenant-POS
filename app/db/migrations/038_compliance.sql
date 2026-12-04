-- US-1204: the annual PCI DSS self-assessment (SAQ A) is recorded by the
-- platform team; the platform console warns when the last one is over a year old.
CREATE TABLE compliance_attestations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('pci_saq_a', 'restore_test', 'penetration_test')),
  completed_at  date NOT NULL,
  completed_by  text NOT NULL,
  result        text NOT NULL DEFAULT 'passed' CHECK (result IN ('passed', 'failed')),
  evidence_url  text NOT NULL DEFAULT '',
  notes         text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX compliance_attestations_kind ON compliance_attestations (kind, completed_at DESC);
