async function getLinkedPortalClientId(supabase, userId) {
  if (!supabase || typeof userId !== 'string' || !userId) return null;
  const { data, error } = await supabase
    .from('client_portal_access')
    .select('client_id')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return data?.client_id || null;
}

module.exports = { getLinkedPortalClientId };
