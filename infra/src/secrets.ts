import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as random from "@pulumi/random";

export interface AppSecrets {
    secretKeyBase: aws.secretsmanager.Secret;
    tokenSigningSecret: aws.secretsmanager.Secret;
}

export interface AllAppSecrets {
    packheavy: AppSecrets;
    electricbrain: AppSecrets;
    // electricbrain's Google Calendar OAuth client secret. Provided
    // by the user as a Pulumi config secret (creds are minted manually
    // in Google Cloud Console for Calendar API scopes) and wrapped in
    // SecretsManager so the host fetches it at container start (run.sh).
    electricbrainGoogleClientSecret: aws.secretsmanager.Secret;
    // electricbrain's VAPID private key for web push. Generate a
    // keypair locally via `mix generate.vapid.keys` and provide the
    // private half here as a Pulumi config secret; the public key is
    // wired as plain env in compute.ts. Empty when notifications
    // aren't configured — the Settings UI shows a warning instead.
    electricbrainVapidPrivateKey: aws.secretsmanager.Secret;
    // electricbrain's Oura OAuth client secret (meals adaptive TDEE).
    // Minted at cloud.ouraring.com/oauth/applications and provided as
    // a Pulumi config secret; empty when Oura isn't configured — the
    // meal settings card hides itself.
    electricbrainOuraClientSecret: aws.secretsmanager.Secret;
}

interface Args {
    electricbrainGoogleClientSecret: pulumi.Output<string>;
    electricbrainVapidPrivateKey: pulumi.Output<string>;
    electricbrainOuraClientSecret: pulumi.Output<string>;
}

// IMPORTANT: existing Pulumi resource names AND SecretsManager `name:`
// values for packheavy are preserved verbatim. Renaming either triggers
// a replace which (a) generates new random SKB/TSS values → invalidates
// all sessions and tokens, and (b) rotates SecretsManager ARNs → breaks
// the ECS task definition's `secrets:` reference until the next
// deploy. Don't touch them.
export function buildSecrets(args: Args): AllAppSecrets {
    return {
        packheavy: {
            secretKeyBase: makeRandomSecret("secret-key-base", "packheavy/secret-key-base"),
            tokenSigningSecret: makeRandomSecret(
                "token-signing-secret",
                "packheavy/token-signing-secret",
            ),
        },
        electricbrain: {
            secretKeyBase: makeRandomSecret(
                "electricbrain-secret-key-base",
                "electricbrain/secret-key-base",
            ),
            tokenSigningSecret: makeRandomSecret(
                "electricbrain-token-signing-secret",
                "electricbrain/token-signing-secret",
            ),
        },
        electricbrainGoogleClientSecret: wrapProvidedSecret(
            "electricbrain-google-client-secret",
            "electricbrain/google-client-secret",
            args.electricbrainGoogleClientSecret,
        ),
        electricbrainVapidPrivateKey: wrapProvidedSecret(
            "electricbrain-vapid-private-key",
            "electricbrain/vapid-private-key",
            args.electricbrainVapidPrivateKey,
        ),
        electricbrainOuraClientSecret: wrapProvidedSecret(
            "electricbrain-oura-client-secret",
            "electricbrain/oura-client-secret",
            args.electricbrainOuraClientSecret,
        ),
    };
}

function makeRandomSecret(resourceName: string, smName: string): aws.secretsmanager.Secret {
    const value = new random.RandomBytes(`${resourceName}-value`, { length: 64 });

    const secret = new aws.secretsmanager.Secret(resourceName, {
        name: smName,
        recoveryWindowInDays: 0,
    });

    new aws.secretsmanager.SecretVersion(`${resourceName}-version`, {
        secretId: secret.id,
        secretString: value.hex,
    });

    return secret;
}

function wrapProvidedSecret(
    resourceName: string,
    smName: string,
    value: pulumi.Output<string>,
): aws.secretsmanager.Secret {
    const secret = new aws.secretsmanager.Secret(resourceName, {
        name: smName,
        recoveryWindowInDays: 0,
    });

    new aws.secretsmanager.SecretVersion(`${resourceName}-version`, {
        secretId: secret.id,
        secretString: value,
    });

    return secret;
}
