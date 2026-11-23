-- Claude 3.5 Haiku / 3.5 Sonnet are retired on OpenRouter (404 "no provider serves this model").
-- Point Medium → Claude Haiku 4.5 and High fallback → GPT-4o.

UPDATE generation_plan_models AS gpm
SET model = 'anthropic/claude-haiku-4.5'
FROM generation_plans AS gp
WHERE gpm."planId" = gp.id
  AND gp.code = 'MEDIUM'
  AND gpm.model IN (
    'anthropic/claude-3.5-haiku',
    'anthropic/claude-3.5-haiku-20241022',
    'anthropic/claude-3-5-haiku-20241022'
  );

UPDATE generation_plan_models AS gpm
SET "fallbackModels" = '["openai/gpt-4o"]'::jsonb
FROM generation_plans AS gp
WHERE gpm."planId" = gp.id
  AND gp.code = 'HIGH'
  AND (
    gpm."fallbackModels"::text LIKE '%claude-3.5-sonnet%'
    OR gpm."fallbackModels"::text LIKE '%claude-3-5-sonnet%'
  );

UPDATE generation_plans
SET
  "descriptionEn" = 'Everyday teaching decks with Claude Haiku 4.5 (GPT-4o fallback). Balanced quality and cost.',
  "descriptionAr" = 'شرائح تدريس يومية بـ Claude Haiku 4.5 (الاحتياطي GPT-4o). توازن بين الجودة والتكلفة.'
WHERE code = 'MEDIUM'
  AND (
    "descriptionEn" LIKE '%Claude 3.5 Haiku%'
    OR "descriptionEn" LIKE '%claude-3.5-haiku%'
  );

UPDATE generation_plans
SET
  "descriptionEn" = 'Publication-ready lectures with Claude Sonnet 4.5 (GPT-4o fallback). Uses more tokens.',
  "descriptionAr" = 'محاضرات جاهزة للنشر بـ Claude Sonnet 4.5 (الاحتياطي GPT-4o). تستهلك رموزاً أكثر.'
WHERE code = 'HIGH'
  AND "descriptionEn" LIKE '%Claude 3.5 Sonnet%';
