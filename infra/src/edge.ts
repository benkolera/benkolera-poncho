import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

interface Args {
    running: boolean;
    packheavyFqdn: string;
    electricbrainFqdn: string;
    domain: string;
    hostedZoneId: string;
    publicSubnetIds: pulumi.Output<string[]>;
    vpcId: pulumi.Output<string>;
    albSecurityGroupId: pulumi.Output<string>;
}

export interface EdgeResult {
    albDnsName: pulumi.Output<string | undefined>;
    packheavyTargetGroupArn: pulumi.Output<string>;
    electricbrainTargetGroupArn: pulumi.Output<string>;
}

// ACM cert (DNS-validated, both subdomains as SANs) + ALB + listeners +
// two target groups (one per app port) + A-alias records.
//
// The ACM cert is kept across hibernation (free, regional). When parked,
// the ALB and target groups go away; A-alias records stay attached to
// the destroyed ALB DNS — they'll resolve to NXDOMAIN-equivalent until
// the ALB is recreated. That's fine for a parked app.
export function buildEdge(args: Args): EdgeResult {
    // Cert covers both subdomains. Existing Pulumi resource name
    // "packheavy" preserved; switching to SAN here is an in-place
    // update (cert re-validates via the new DNS validation record).
    const cert = new aws.acm.Certificate("packheavy", {
        domainName: args.packheavyFqdn,
        subjectAlternativeNames: [args.electricbrainFqdn],
        validationMethod: "DNS",
    });

    // Existing validation record for packheavy fqdn — do not rename.
    const packheavyValidationRecord = new aws.route53.Record("cert-validation", {
        zoneId: args.hostedZoneId,
        name: cert.domainValidationOptions[0].resourceRecordName,
        type: cert.domainValidationOptions[0].resourceRecordType,
        ttl: 60,
        records: [cert.domainValidationOptions[0].resourceRecordValue],
        allowOverwrite: true,
    });

    // New validation record for the electricbrain SAN.
    const electricbrainValidationRecord = new aws.route53.Record("cert-validation-electricbrain", {
        zoneId: args.hostedZoneId,
        name: cert.domainValidationOptions[1].resourceRecordName,
        type: cert.domainValidationOptions[1].resourceRecordType,
        ttl: 60,
        records: [cert.domainValidationOptions[1].resourceRecordValue],
        allowOverwrite: true,
    });

    const validation = new aws.acm.CertificateValidation("packheavy", {
        certificateArn: cert.arn,
        validationRecordFqdns: [
            packheavyValidationRecord.fqdn,
            electricbrainValidationRecord.fqdn,
        ],
    });

    if (!args.running) {
        // ALB / TGs / listener / A-records all gone while parked.
        return {
            albDnsName: pulumi.output(undefined),
            packheavyTargetGroupArn: pulumi.output("") as pulumi.Output<string>,
            electricbrainTargetGroupArn: pulumi.output("") as pulumi.Output<string>,
        };
    }

    const packheavyTg = new aws.lb.TargetGroup("packheavy", {
        name: "packheavy",
        port: 4000,
        protocol: "HTTP",
        targetType: "ip",
        vpcId: args.vpcId,
        healthCheck: {
            path: "/health",
            matcher: "200",
            interval: 15,
            healthyThreshold: 2,
            unhealthyThreshold: 3,
            timeout: 5,
        },
        // LiveView WebSockets reconnect via the same backend — sticky
        // helps when the service ever scales beyond one task.
        stickiness: {
            type: "lb_cookie",
            cookieDuration: 86400,
            enabled: true,
        },
        deregistrationDelay: 30,
    });

    const electricbrainTg = new aws.lb.TargetGroup("electricbrain", {
        name: "electricbrain",
        port: 4001,
        protocol: "HTTP",
        targetType: "ip",
        vpcId: args.vpcId,
        healthCheck: {
            path: "/health",
            matcher: "200",
            interval: 15,
            healthyThreshold: 2,
            unhealthyThreshold: 3,
            timeout: 5,
        },
        stickiness: {
            type: "lb_cookie",
            cookieDuration: 86400,
            enabled: true,
        },
        deregistrationDelay: 30,
    });

    const alb = new aws.lb.LoadBalancer("packheavy", {
        name: "packheavy",
        internal: false,
        loadBalancerType: "application",
        securityGroups: [args.albSecurityGroupId],
        subnets: args.publicSubnetIds,
        idleTimeout: 120,
    });

    new aws.lb.Listener("http-redirect", {
        loadBalancerArn: alb.arn,
        port: 80,
        protocol: "HTTP",
        defaultActions: [
            {
                type: "redirect",
                redirect: {
                    port: "443",
                    protocol: "HTTPS",
                    statusCode: "HTTP_301",
                },
            },
        ],
    });

    // HTTPS listener — default action forwards to packheavy (existing
    // behavior). A higher-priority listener rule below routes the
    // electricbrain host header to the electricbrain target group.
    const httpsListener = new aws.lb.Listener(
        "https",
        {
            loadBalancerArn: alb.arn,
            port: 443,
            protocol: "HTTPS",
            sslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
            certificateArn: cert.arn,
            defaultActions: [{ type: "forward", targetGroupArn: packheavyTg.arn }],
        },
        { dependsOn: [validation] },
    );

    new aws.lb.ListenerRule("electricbrain-host", {
        listenerArn: httpsListener.arn,
        priority: 100,
        conditions: [
            {
                hostHeader: { values: [args.electricbrainFqdn] },
            },
        ],
        actions: [{ type: "forward", targetGroupArn: electricbrainTg.arn }],
    });

    // Existing packheavy A-record — do not rename.
    new aws.route53.Record("packheavy-a", {
        zoneId: args.hostedZoneId,
        name: args.packheavyFqdn,
        type: "A",
        aliases: [
            {
                name: alb.dnsName,
                zoneId: alb.zoneId,
                evaluateTargetHealth: true,
            },
        ],
    });

    // New electricbrain A-record — same ALB, different host header
    // sends it to a different target group via the listener rule above.
    new aws.route53.Record("electricbrain-a", {
        zoneId: args.hostedZoneId,
        name: args.electricbrainFqdn,
        type: "A",
        aliases: [
            {
                name: alb.dnsName,
                zoneId: alb.zoneId,
                evaluateTargetHealth: true,
            },
        ],
    });

    return {
        albDnsName: alb.dnsName,
        packheavyTargetGroupArn: packheavyTg.arn,
        electricbrainTargetGroupArn: electricbrainTg.arn,
    };
}
