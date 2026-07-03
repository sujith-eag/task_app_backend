/**
 * OAuth Client Service
 *
 * Manages OAuth client registration, validation, and lifecycle.
 * Supports admin approval workflow for student project clients.
 *
 * @module services/oauth/clientService
 */

import OAuthClient from '../../../models/oauthClientModel.js';
import {
  generateClientId,
  generateClientSecret
} from '../../../utils/oauthCrypto.js';

// ============================================================================
// Response Formatting
// ============================================================================

/**
 * Format a client document for API responses
 * @param {Object} client - Mongoose client document
 * @returns {Object} API-safe client object
 */
export function formatClientForApi(client) {
  const owner = client.requested_by;

  return {
    _id: client._id,
    client_id: client.client_id,
    name: client.client_name,
    description: client.description ?? null,
    status: client.status,
    redirect_uris: client.redirect_uris,
    requested_scopes: client.requested_scopes,
    allowed_scopes: client.allowed_scopes,
    client_type: client.client_type,
    logo_uri: client.logo_uri ?? null,
    homepage_url: client.homepage_url ?? null,
    owner: owner && typeof owner === 'object'
      ? { _id: owner._id, name: owner.name, email: owner.email }
      : owner,
    created_at: client.createdAt,
    reviewed_at: client.reviewed_at ?? null,
    rejection_reason: client.rejection_reason ?? null,
  };
}

// ============================================================================
// Client Registration
// ============================================================================

/**
 * Register a new OAuth client application
 * Public clients use PKCE only (no client secret at token endpoint).
 */
export async function registerClient({
  name,
  description,
  redirectUris,
  scopes = ['openid', 'profile', 'email'],
  isFirstParty = false,
  ownerId,
  metadata = {}
}) {
  const clientId = generateClientId();

  const client = await OAuthClient.create({
    client_id: clientId,
    client_name: name,
    description,
    redirect_uris: redirectUris,
    requested_scopes: scopes,
    allowed_scopes: isFirstParty ? scopes : [],
    client_type: 'public',
    requested_by: ownerId,
    logo_uri: metadata.logo_uri,
    homepage_url: metadata.homepage_url,
    status: isFirstParty ? 'approved' : 'pending',
    reviewed_at: isFirstParty ? new Date() : undefined,
    reviewed_by: isFirstParty ? ownerId : undefined,
  });

  return { client, clientId, clientSecret: null };
}

/**
 * Validate client credentials at the token endpoint
 */
export async function validateClient(clientId, clientSecret) {
  const client = await OAuthClient.findActiveClient(clientId)
    .select('+client_secret_hash');

  if (!client) {
    return { isValid: false, error: 'Client not found or inactive' };
  }

  // Public clients authenticate with client_id + PKCE only
  if (client.client_type === 'public') {
    return { isValid: true, client };
  }

  if (!clientSecret) {
    return { isValid: false, error: 'Client authentication required' };
  }

  const isSecretValid = await client.verifySecret(clientSecret);
  if (!isSecretValid) {
    return { isValid: false, error: 'Invalid client secret' };
  }

  return { isValid: true, client };
}

/**
 * Validate redirect URI for a client
 */
export async function validateRedirectUri(clientId, redirectUri) {
  const client = await OAuthClient.findActiveClient(clientId);

  if (!client) {
    return { isValid: false, error: 'Client not found or inactive' };
  }

  if (!client.isValidRedirectUri(redirectUri)) {
    return { isValid: false, error: 'Invalid redirect URI', client };
  }

  return { isValid: true, client };
}

/**
 * Validate requested scopes against client allowed_scopes
 */
export function validateScopes(client, requestedScopes) {
  const effectiveAllowed = client.allowed_scopes?.length
    ? client.allowed_scopes
    : client.requested_scopes;

  const grantedScopes = [];
  const deniedScopes = [];

  for (const scope of requestedScopes) {
    if (effectiveAllowed.includes(scope)) {
      grantedScopes.push(scope);
    } else {
      deniedScopes.push(scope);
    }
  }

  return {
    isValid: deniedScopes.length === 0,
    grantedScopes,
    deniedScopes,
  };
}

// ============================================================================
// Client Lifecycle Management
// ============================================================================

export async function approveClient(clientId, adminId, { notes = '', allowedScopes = null } = {}) {
  const client = await OAuthClient.findOne({ client_id: clientId });

  if (!client) {
    return { success: false, error: 'Client not found' };
  }

  if (client.status !== 'pending') {
    return { success: false, error: `Cannot approve client with status: ${client.status}` };
  }

  const scopes = allowedScopes?.length
    ? allowedScopes
    : (client.requested_scopes?.length
      ? client.requested_scopes
      : ['openid', 'profile', 'email']);

  client.allowed_scopes = scopes;
  client.status = 'approved';
  client.reviewed_by = adminId;
  client.reviewed_at = new Date();

  await client.save();

  return { success: true, client };
}

export async function rejectClient(clientId, adminId, reason = '') {
  const client = await OAuthClient.findOne({ client_id: clientId });

  if (!client) {
    return { success: false, error: 'Client not found' };
  }

  if (client.status !== 'pending') {
    return { success: false, error: `Cannot reject client with status: ${client.status}` };
  }

  client.status = 'rejected';
  client.reviewed_by = adminId;
  client.reviewed_at = new Date();
  client.rejection_reason = reason;

  await client.save();

  return { success: true, client };
}

export async function suspendClient(clientId, adminId, reason = '') {
  const client = await OAuthClient.findOne({ client_id: clientId });

  if (!client) {
    return { success: false, error: 'Client not found' };
  }

  if (client.status !== 'approved') {
    return { success: false, error: `Cannot suspend client with status: ${client.status}` };
  }

  client.status = 'suspended';
  client.rejection_reason = reason;

  await client.save();

  return { success: true, client };
}

export async function reactivateClient(clientId, adminId) {
  const client = await OAuthClient.findOne({ client_id: clientId });

  if (!client) {
    return { success: false, error: 'Client not found' };
  }

  if (client.status !== 'suspended') {
    return { success: false, error: `Cannot reactivate client with status: ${client.status}` };
  }

  client.status = 'approved';
  await client.save();

  return { success: true, client };
}

export async function rotateClientSecret(clientId, requesterId) {
  const client = await OAuthClient.findOne({ client_id: clientId });

  if (!client) {
    return { success: false, error: 'Client not found' };
  }

  if (client.requested_by?.toString() !== requesterId.toString()) {
    return { success: false, error: 'Not authorized to rotate secret' };
  }

  const newSecret = generateClientSecret();
  await client.setSecret(newSecret);

  return { success: true, newSecret };
}

// ============================================================================
// Client Queries
// ============================================================================

export async function getClientPublicInfo(clientId) {
  const client = await OAuthClient.findActiveClient(clientId);

  if (!client) {
    return null;
  }

  return {
    client_id: client.client_id,
    name: client.client_name,
    description: client.description,
    logo_uri: client.logo_uri,
    scopes: client.allowed_scopes,
  };
}

export async function getClientForOwner(clientId, ownerId) {
  const client = await OAuthClient.findOne({
    client_id: clientId,
    requested_by: ownerId,
  });

  if (!client) {
    return null;
  }

  return formatClientForApi(client);
}

export async function getClientById(clientId) {
  const client = await OAuthClient.findOne({ client_id: clientId });
  return client ? formatClientForApi(client) : null;
}

export async function listPendingClients({ page = 1, limit = 20 } = {}) {
  const skip = (page - 1) * limit;

  const [clients, total] = await Promise.all([
    OAuthClient.find({ status: 'pending' })
      .populate('requested_by', 'name email')
      .sort({ createdAt: 1 })
      .skip(skip)
      .limit(limit),
    OAuthClient.countDocuments({ status: 'pending' }),
  ]);

  return {
    clients: clients.map(formatClientForApi),
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit) || 1,
    },
  };
}

export async function listAllClients({
  page = 1,
  limit = 20,
  status,
  search = '',
} = {}) {
  const skip = (page - 1) * limit;
  const query = {};

  if (status && status !== 'all') {
    query.status = status;
  }

  if (search) {
    query.$or = [
      { client_name: { $regex: search, $options: 'i' } },
      { client_id: { $regex: search, $options: 'i' } },
      { description: { $regex: search, $options: 'i' } },
    ];
  }

  const [clients, total] = await Promise.all([
    OAuthClient.find(query)
      .populate('requested_by', 'name email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    OAuthClient.countDocuments(query),
  ]);

  return {
    clients: clients.map(formatClientForApi),
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit) || 1,
    },
  };
}

export async function listOwnerClients(ownerId) {
  const clients = await OAuthClient.find({ requested_by: ownerId })
    .sort({ createdAt: -1 });

  return clients.map(formatClientForApi);
}

export async function updateClient(clientId, ownerId, updates) {
  const client = await OAuthClient.findOne({
    client_id: clientId,
    requested_by: ownerId,
  });

  if (!client) {
    return { success: false, error: 'Client not found or not authorized' };
  }

  if (updates.name !== undefined) client.client_name = updates.name;
  if (updates.description !== undefined) client.description = updates.description;
  if (updates.redirect_uris !== undefined) client.redirect_uris = updates.redirect_uris;
  if (updates.logo_uri !== undefined) client.logo_uri = updates.logo_uri;
  if (updates.homepage_url !== undefined) client.homepage_url = updates.homepage_url;

  await client.save();

  return { success: true, client: formatClientForApi(client) };
}

export async function deleteClient(clientId, requesterId, isAdmin = false) {
  const query = { client_id: clientId };

  if (!isAdmin) {
    query.requested_by = requesterId;
  }

  const client = await OAuthClient.findOne(query);

  if (!client) {
    return { success: false, error: 'Client not found or not authorized' };
  }

  if (!isAdmin && client.status === 'approved') {
    return { success: false, error: 'Approved clients can only be deleted by an admin' };
  }

  await client.deleteOne();

  return { success: true };
}

export async function getOAuthStats() {
  const [
    totalClients,
    pendingClients,
    approvedClients,
    suspendedClients,
    rejectedClients,
  ] = await Promise.all([
    OAuthClient.countDocuments(),
    OAuthClient.countDocuments({ status: 'pending' }),
    OAuthClient.countDocuments({ status: 'approved' }),
    OAuthClient.countDocuments({ status: 'suspended' }),
    OAuthClient.countDocuments({ status: 'rejected' }),
  ]);

  return {
    totalClients,
    pendingClients,
    activeClients: approvedClients,
    suspendedClients,
    rejectedClients,
    lastUpdated: new Date().toISOString(),
  };
}

export default {
  formatClientForApi,
  registerClient,
  validateClient,
  validateRedirectUri,
  validateScopes,
  approveClient,
  rejectClient,
  suspendClient,
  reactivateClient,
  rotateClientSecret,
  getClientPublicInfo,
  getClientForOwner,
  getClientById,
  listPendingClients,
  listAllClients,
  listOwnerClients,
  updateClient,
  deleteClient,
  getOAuthStats,
};
