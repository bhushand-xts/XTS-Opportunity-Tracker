-- Submission format (Technical + Cost volumes / Single combined proposal) was removed from the opportunity form.
ALTER TABLE tbl_opportunity DROP COLUMN IF EXISTS doc_submission_format;
ALTER TABLE tbl_opportunity_tracker DROP COLUMN IF EXISTS doc_submission_format;
