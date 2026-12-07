const { EXTRACTION_SCHEMAS } = require('./extractionSchema');
const { normalizeLabel } = require('./extractionVersioning');

function assertAliasCategory(category) {
  if (!Object.prototype.hasOwnProperty.call(EXTRACTION_SCHEMAS, category)) {
    const error = new Error(`The extraction category "${category}" is not supported yet.`);
    error.status = 422;
    throw error;
  }
}

function assertCanonicalField(category, canonicalField) {
  const schema = EXTRACTION_SCHEMAS[category];
  if (!/^[a-z][a-z0-9_]{0,79}$/.test(canonicalField)
    || (!schema.additionalProperties && !Object.prototype.hasOwnProperty.call(schema.properties || {}, canonicalField))) {
    const error = new Error(`"${canonicalField}" is not a canonical field for ${category}.`);
    error.status = 400;
    throw error;
  }
}

async function getExtractionAliases(userId, category, supabaseClient) {
  assertAliasCategory(category);
  if (!supabaseClient) {
    const error = new Error('Field aliases require the configured cloud database.');
    error.status = 503;
    throw error;
  }

  const [systemResult, practiceResult] = await Promise.all([
    supabaseClient.from('extraction_field_aliases')
      .select('alias_label, normalized_alias, canonical_field')
      .eq('category', category)
      .is('owner_user_id', null),
    supabaseClient.from('extraction_field_aliases')
      .select('id, alias_label, normalized_alias, canonical_field')
      .eq('category', category)
      .eq('owner_user_id', userId),
  ]);
  if (systemResult.error || practiceResult.error) {
    const error = new Error('The field-alias registry is unavailable. Apply the extraction-field-aliases migration and retry.');
    error.status = 503;
    error.cause = systemResult.error || practiceResult.error;
    throw error;
  }

  const aliases = new Map();
  for (const row of systemResult.data || []) {
    aliases.set(row.normalized_alias, {
      aliasLabel: row.alias_label,
      normalizedAlias: row.normalized_alias,
      canonicalField: row.canonical_field,
      source: 'system',
    });
  }
  for (const row of practiceResult.data || []) {
    aliases.set(row.normalized_alias, {
      id: row.id,
      aliasLabel: row.alias_label,
      normalizedAlias: row.normalized_alias,
      canonicalField: row.canonical_field,
      source: 'practice',
    });
  }
  return aliases;
}

function mapExtractionFields(data, category, aliases, relatedFields = {}) {
  assertAliasCategory(category);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const error = new Error('The extraction result must be a JSON object.');
    error.status = 422;
    throw error;
  }

  const properties = EXTRACTION_SCHEMAS[category].properties || {};
  const entries = Object.entries(data);
  const mapped = {};
  const fieldSourceLabels = {};
  const aliasMappings = [];
  const directKeys = new Set(entries
    .map(([key]) => key)
    .filter((key) => Object.prototype.hasOwnProperty.call(properties, key)));
  const orderedEntries = entries.sort(([left], [right]) => {
    const leftDirect = directKeys.has(left) ? 0 : 1;
    const rightDirect = directKeys.has(right) ? 0 : 1;
    return leftDirect - rightDirect;
  });

  for (const [rawLabel, value] of orderedEntries) {
    const normalizedLabel = normalizeLabel(rawLabel);
    const alias = directKeys.has(rawLabel) ? null : aliases.get(normalizedLabel);
    const target = alias?.canonicalField || rawLabel;
    if (Object.prototype.hasOwnProperty.call(mapped, target)) {
      if (JSON.stringify(mapped[target]) !== JSON.stringify(value)) {
        const error = new Error(`Conflicting source labels map to "${target}". Resolve the field alias before retrying.`);
        error.status = 422;
        error.code = 'AMBIGUOUS_FIELD_ALIAS';
        throw error;
      }
    } else {
      mapped[target] = value;
      fieldSourceLabels[target] = rawLabel;
    }

    if (alias) {
      aliasMappings.push({
        raw_label: rawLabel,
        normalized_alias: normalizedLabel,
        canonical_field: target,
        source: alias.source,
      });
    }
  }

  const mappedRelated = {};
  for (const [name, values] of Object.entries(relatedFields)) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      mappedRelated[name] = values;
      continue;
    }
    mappedRelated[name] = {};
    for (const [rawLabel, value] of Object.entries(values)) {
      const target = Object.prototype.hasOwnProperty.call(properties, rawLabel)
        ? rawLabel
        : aliases.get(normalizeLabel(rawLabel))?.canonicalField || rawLabel;
      if (Object.prototype.hasOwnProperty.call(mappedRelated[name], target)
        && JSON.stringify(mappedRelated[name][target]) !== JSON.stringify(value)) {
        const error = new Error(`Conflicting source labels map to "${target}". Resolve the field alias before retrying.`);
        error.status = 422;
        error.code = 'AMBIGUOUS_FIELD_ALIAS';
        throw error;
      }
      mappedRelated[name][target] = value;
    }
  }

  return { data: mapped, relatedFields: mappedRelated, fieldSourceLabels, aliasMappings };
}

function normalizePracticeAlias({ category, aliasLabel, canonicalField }) {
  assertAliasCategory(category);
  if (typeof aliasLabel !== 'string' || aliasLabel.trim().length < 1 || aliasLabel.trim().length > 160) {
    const error = new Error('Alias labels must contain between 1 and 160 characters.');
    error.status = 400;
    throw error;
  }
  if (typeof canonicalField !== 'string') {
    const error = new Error('A canonical field is required.');
    error.status = 400;
    throw error;
  }
  const normalizedAlias = normalizeLabel(aliasLabel);
  if (!normalizedAlias || normalizedAlias.length > 160) {
    const error = new Error('The alias label cannot be normalized safely.');
    error.status = 400;
    throw error;
  }
  assertCanonicalField(category, canonicalField);
  return { category, aliasLabel: aliasLabel.trim(), normalizedAlias, canonicalField };
}

module.exports = {
  assertCanonicalField,
  assertAliasCategory,
  getExtractionAliases,
  mapExtractionFields,
  normalizePracticeAlias,
};
