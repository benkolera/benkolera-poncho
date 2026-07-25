import * as pulumi from "@pulumi/pulumi";

import { buildNetwork } from "./src/network.ts";
import { buildSecrets } from "./src/secrets.ts";
import { buildDatabase } from "./src/database.ts";
import { buildRegistry } from "./src/registry.ts";
import { buildHost } from "./src/host.ts";
import { buildIdentity } from "./src/identity.ts";

// The Pulumi project name in Pulumi.yaml is still "packheavy" so this
// stack continues to address the existing S3 state. The config namespace
// matches the project name (Pulumi convention), so all new config keys
// also live under `packheavy:`.
const cfg = new pulumi.Config("packheavy");

const config = {
    domain: cfg.require("domain"),
    // Packheavy subdomain — existing config key, do not rename.
    subdomain: cfg.require("subdomain"),
    // Electricbrain subdomain — new.
    electricbrainSubdomain: cfg.require("electricbrainSubdomain"),
    hostedZoneId: cfg.require("hostedZoneId"),
    imageTag: cfg.require("imageTag"),
    running: cfg.requireBoolean("running"),
    enableAuth0: cfg.requireBoolean("enableAuth0"),
    // Required only when enableAuth0 is true; identity.ts validates.
    allowedEmails: cfg.getSecret("allowedEmails"),
    googleClientId: cfg.getSecret("googleClientId"),
    googleClientSecret: cfg.getSecret("googleClientSecret"),
    auth0Domain: cfg.getSecret("auth0Domain"),
    auth0MgmtClientId: cfg.getSecret("auth0MgmtClientId"),
    auth0MgmtClientSecret: cfg.getSecret("auth0MgmtClientSecret"),
    // electricbrain Google Calendar OAuth (Calendar API scopes — distinct
    // from the Auth0 Google sign-in connection above).
    electricbrainGoogleClientId: cfg.getSecret("electricbrainGoogleClientId"),
    electricbrainGoogleClientSecret: cfg.getSecret("electricbrainGoogleClientSecret"),
    // electricbrain web push (VAPID). Generate the keypair locally with
    // `mix generate.vapid.keys` and set all three here.
    electricbrainVapidPublicKey: cfg.getSecret("electricbrainVapidPublicKey"),
    electricbrainVapidPrivateKey: cfg.getSecret("electricbrainVapidPrivateKey"),
    electricbrainVapidSubject: cfg.getSecret("electricbrainVapidSubject"),
    // electricbrain Oura OAuth (daily calorie burn -> meals adaptive
    // TDEE). Register at cloud.ouraring.com/oauth/applications with
    // redirect URI https://<electricbrain fqdn>/oauth/oura/callback.
    electricbrainOuraClientId: cfg.getSecret("electricbrainOuraClientId"),
    electricbrainOuraClientSecret: cfg.getSecret("electricbrainOuraClientSecret"),
};

const packheavyFqdn = `${config.subdomain}.${config.domain}`;
const electricbrainFqdn = `${config.electricbrainSubdomain}.${config.domain}`;

// Logical database names on the shared RDS instance. The Pulumi
// resource creates a single physical DB called "packheavy" (existing).
// Electricbrain's "electricbrain" database is created lazily at app
// boot by Electricbrain.Release.migrate's storage_up step.
const packheavyDatabaseName = "packheavy";
const electricbrainDatabaseName = "electricbrain";

const network = buildNetwork({ running: config.running });

const registry = buildRegistry();

// electricbrainGoogleClientSecret / VapidPrivateKey are required by
// buildSecrets even when unwired — the SecretsManager secret resources
// still get created (with empty content) so their ARNs can be referenced
// unconditionally. Default to empty string when unset.
const secrets = buildSecrets({
    electricbrainGoogleClientSecret:
        config.electricbrainGoogleClientSecret ?? pulumi.output(""),
    electricbrainVapidPrivateKey:
        config.electricbrainVapidPrivateKey ?? pulumi.output(""),
    electricbrainOuraClientSecret:
        config.electricbrainOuraClientSecret ?? pulumi.output(""),
});

const database = buildDatabase({
    running: config.running,
    subnetIds: network.privateSubnetIds,
    dbSecurityGroupId: network.dbSecurityGroupId,
});

const identity = buildIdentity({
    enabled: config.enableAuth0,
    packheavyFqdn,
    electricbrainFqdn,
    allowedEmails: config.allowedEmails,
    googleClientId: config.googleClientId,
    googleClientSecret: config.googleClientSecret,
    auth0Domain: config.auth0Domain,
    auth0MgmtClientId: config.auth0MgmtClientId,
    auth0MgmtClientSecret: config.auth0MgmtClientSecret,
});

const host = buildHost({
    running: config.running,
    packheavyFqdn,
    electricbrainFqdn,
    packheavyDatabaseName,
    electricbrainDatabaseName,
    electricbrainGoogleClientId: config.electricbrainGoogleClientId,
    electricbrainVapidPublicKey: config.electricbrainVapidPublicKey,
    electricbrainVapidSubject: config.electricbrainVapidSubject,
    electricbrainOuraClientId: config.electricbrainOuraClientId,
    imageTag: config.imageTag,
    domain: config.domain,
    hostedZoneId: config.hostedZoneId,
    publicSubnetIds: network.publicSubnetIds,
    hostSecurityGroupId: network.hostSecurityGroupId,
    repository: registry.repository,
    appSecrets: secrets,
    database,
    identity,
});

export const hostPublicIp = host.publicIp;
export const hostInstanceId = host.instanceId;
export const ecrRepositoryUrl = registry.repository.repositoryUrl;
export const databaseEndpoint = database.endpoint;
export const packheavyAuth0ClientId = identity.packheavy.clientId;
export const electricbrainAuth0ClientId = identity.electricbrain.clientId;
export const auth0Domain = identity.domain;
export const auth0Issuer = identity.issuer;
// Convenience: paste this URL into your Google OAuth client's
// "Authorised redirect URIs" after `pulumi up` provisions Auth0.
export const auth0GoogleRedirectUri = identity.googleRedirectUri;
export const packheavyUrl = pulumi.interpolate`https://${packheavyFqdn}`;
export const electricbrainUrl = pulumi.interpolate`https://${electricbrainFqdn}`;
