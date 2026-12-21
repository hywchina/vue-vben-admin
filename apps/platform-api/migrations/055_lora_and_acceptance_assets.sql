-- Keep LoRA distinct from file type and from managed model publication.
ALTER TABLE assets DROP CONSTRAINT assets_generation_category_check,
  ADD CONSTRAINT assets_generation_category_check
  CHECK (generation_category IN ('cmf', 'component', 'cabin', 'report', 'lora')),
  ADD CONSTRAINT assets_lora_kind_check CHECK (generation_category <> 'lora' OR kind = 'model');
ALTER TABLE asset_folders DROP CONSTRAINT asset_folders_generation_category_check,
  ADD CONSTRAINT asset_folders_generation_category_check
  CHECK (generation_category IN ('cmf', 'component', 'cabin', 'report', 'lora'));

UPDATE assets SET generation_category = 'lora'
WHERE source = 'workflow' AND source_app_key = 'lora-training' AND kind = 'model'
  AND generation_category IS NULL AND folder_id IS NULL AND deleted_at IS NULL;

-- Only archive the known smoke.py fixture. Keep versions, objects and references.
WITH samples AS (
  SELECT a.project_id, a.owner_id, a.id
  FROM assets a JOIN projects p ON p.id = a.project_id
  JOIN asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
  WHERE p.name ~ '^离线迁移验收 [0-9a-f]{12}$'
    AND a.name = '迁移测试红色方图' AND a.source = 'upload' AND a.kind = 'image'
    AND v.original_filename = 'migration.png' AND v.mime_type = 'image/png' AND v.size_bytes = 1880
    AND a.deleted_at IS NULL AND a.folder_id IS NULL AND a.generation_category IS NULL
    AND a.saved_at IS NOT NULL AND a.status = 'available' AND a.current_version = 1
), folders AS (
  INSERT INTO asset_folders (project_id, name, created_by)
  SELECT DISTINCT ON (project_id) project_id, '部署验收样本', owner_id FROM samples ORDER BY project_id, id
  ON CONFLICT DO NOTHING RETURNING id, project_id
)
UPDATE assets a SET folder_id = f.id
FROM samples s JOIN folders f ON f.project_id = s.project_id WHERE a.id = s.id;
