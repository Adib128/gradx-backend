-- Composite indexes for hot course report queries (Layer 3 caching/performance)
CREATE INDEX IF NOT EXISTS "students_courseId_departement_section_idx"
  ON "students"("courseId", "departement", "section");

CREATE INDEX IF NOT EXISTS "assessments_tenantId_courseId_idx"
  ON "assessments"("tenantId", "courseId");

CREATE INDEX IF NOT EXISTS "grading_scans_tenantId_assessmentId_status_confirmedAt_idx"
  ON "grading_scans"("tenantId", "assessmentId", "status", "confirmedAt");
