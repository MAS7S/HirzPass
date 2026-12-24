// Earlier versions created addresses on these domains, but nothing delivers their mail.
const undelivered = /@(?:[a-z0-9-]+\.)*(?:hirzmask\.app|relay\.hirzpass\.local)(?![a-z0-9-]|\.[a-z0-9])/i;

export function usesUndeliveredEmail(item) {
  if (!item) return false;
  const fields = [item.title, item.username, item.email, item.alias, item.notes,
    ...(Array.isArray(item.customFields) ? item.customFields.map(field => field?.value) : [])];
  return fields.some(value => typeof value === 'string' && undelivered.test(value))
    || (item.payload && typeof item.payload === 'object' ? usesUndeliveredEmail(item.payload) : false);
}
