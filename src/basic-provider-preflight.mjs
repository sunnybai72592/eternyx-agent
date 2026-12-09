import { PROFILE } from './openrouter-mock-transport.mjs';

function listedZero(value) {
  return value === 0 || (typeof value === 'string' && /^0(?:\.0+)?$/.test(value));
}

export function checkBasicProvider(catalog) {
  const report = { plan: 'basic', model: PROFILE.model, provider: PROFILE.providerSlug, eligibleForProbe: false };
  const data = catalog?.data;
  if (data?.id !== PROFILE.model || !Array.isArray(data.endpoints)) {
    return { ...report, reason: 'MODEL_LISTING_MISMATCH' };
  }
  const matches = data.endpoints.filter(endpoint => endpoint?.tag === PROFILE.providerSlug);
  if (matches.length !== 1 || matches[0].provider_name !== PROFILE.providerLabel) {
    return { ...report, reason: 'PROVIDER_LISTING_MISMATCH' };
  }
  const { pricing, supported_parameters: parameters, status } = matches[0];
  if (status !== 0) return { ...report, reason: 'ENDPOINT_UNAVAILABLE' };
  if (!listedZero(pricing?.prompt) || !listedZero(pricing?.completion) ||
      !Object.values(pricing).every(listedZero)) {
    return { ...report, reason: 'PRICE_UNCONFIRMED' };
  }
  if (!Array.isArray(parameters) || !['tools', 'tool_choice'].every(p => parameters.includes(p))) {
    return { ...report, reason: 'TOOLS_UNCONFIRMED' };
  }
  return { ...report, eligibleForProbe: true, reason: 'LISTING_MATCHES' };
}
