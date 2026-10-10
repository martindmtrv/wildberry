import fs from 'fs';
import path from 'path';
import {
  Environment,
  JWSRenewalInfoDecodedPayload,
  JWSTransactionDecodedPayload,
  ResponseBodyV2DecodedPayload,
  SignedDataVerifier,
} from '@apple/app-store-server-library';
import { appleConfig } from '../config';
import Logger from './Logger';

/**
 * An App Store Server Notification V2 whose signature has been verified,
 * with the signed transaction and renewal info inside it verified and
 * decoded too.
 */
export interface VerifiedNotification extends ResponseBodyV2DecodedPayload {
  transaction?: JWSTransactionDecodedPayload;
  renewalInfo?: JWSRenewalInfoDecodedPayload;
}

// Only these two are ever verified against: the library's Xcode and
// LocalTesting environments skip the certificate chain check.
const ENVIRONMENTS: Record<string, Environment> = {
  Production: Environment.PRODUCTION,
  Sandbox: Environment.SANDBOX,
};

const verifiers = new Map<Environment, SignedDataVerifier>();

function loadRootCAs(): Buffer[] {
  const dir = appleConfig.rootCaDir || path.join(__dirname, '..', '..', 'certs');
  const roots = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.cer'))
    .map((file) => fs.readFileSync(path.join(dir, file)));
  if (roots.length === 0) {
    throw new Error(`No Apple root CA certificates (.cer) in ${dir}`);
  }
  return roots;
}

function verifierFor(environment: Environment): SignedDataVerifier {
  let verifier = verifiers.get(environment);
  if (!verifier) {
    if (!appleConfig.bundleId) {
      throw new Error('APPLE_BUNDLE_ID is required to verify App Store notifications');
    }
    if (environment === Environment.PRODUCTION && appleConfig.appAppleId === undefined) {
      throw new Error('APPLE_APP_APPLE_ID is required to verify Production notifications');
    }
    verifier = new SignedDataVerifier(
      loadRootCAs(),
      appleConfig.onlineChecks,
      environment,
      appleConfig.bundleId,
      appleConfig.appAppleId
    );
    verifiers.set(environment, verifier);
  }
  return verifier;
}

/**
 * Reads the environment a notification claims to be from, without trusting
 * it: it only picks which verifier checks the signature, and that verifier
 * rejects a payload whose signed environment doesn't match its own.
 */
function claimedEnvironment(signedPayload: string): Environment {
  const parts = signedPayload.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWS format');
  }
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
  const claimed =
    payload?.data?.environment ??
    payload?.summary?.environment ??
    payload?.appData?.environment;
  const environment = ENVIRONMENTS[claimed];
  if (!environment) {
    throw new Error(`Unsupported notification environment: ${claimed}`);
  }
  if (appleConfig.environment && appleConfig.environment !== claimed) {
    throw new Error(`Notifications from ${claimed} are not accepted`);
  }
  return environment;
}

/**
 * Verifies an App Store Server Notification V2 and the signed data inside it.
 * Each JWS must be signed by a certificate chain that leads to an Apple root
 * CA, and must be for this app (bundle ID, and app Apple ID in Production).
 * @param signedPayload The signedPayload from Apple's request body
 * @returns The verified, decoded notification
 * @throws If any signature, chain or app identifier check fails
 */
export async function verifyNotification(signedPayload: string): Promise<VerifiedNotification> {
  const verifier = verifierFor(claimedEnvironment(signedPayload));
  try {
    const notification: VerifiedNotification = await verifier.verifyAndDecodeNotification(signedPayload);
    const { signedTransactionInfo, signedRenewalInfo } = notification.data ?? {};
    if (signedTransactionInfo) {
      notification.transaction = await verifier.verifyAndDecodeTransaction(signedTransactionInfo);
    }
    if (signedRenewalInfo) {
      notification.renewalInfo = await verifier.verifyAndDecodeRenewalInfo(signedRenewalInfo);
    }
    return notification;
  } catch (error) {
    Logger.warn('App Store notification failed verification', { error });
    throw new Error('Failed to verify JWS signature');
  }
}
