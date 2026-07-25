import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as awsx from "@pulumi/awsx";

interface Args {
    running: boolean;
}

interface Result {
    vpcId: pulumi.Output<string>;
    publicSubnetIds: pulumi.Output<string[]>;
    privateSubnetIds: pulumi.Output<string[]>;
    // The single EC2 host's security group. Named "host" — it fronts
    // both apps via Caddy (80/443 from the world) and is the only thing
    // allowed to talk to RDS.
    hostSecurityGroupId: pulumi.Output<string>;
    dbSecurityGroupId: pulumi.Output<string>;
}

// Tier 3 topology: a single EC2 host in a PUBLIC subnet reaches
// everything (ECR, Secrets Manager, Auth0, Google) directly over the
// (free) Internet Gateway — so there is NO NAT gateway and NO interface
// VPC endpoints. That pair used to cost ~US$90/mo between them; deleting
// both is the bulk of the savings.
//
// Two AZs are still declared because the RDS subnet group requires ≥2.
// The host itself only ever lives in the first public subnet.
export function buildNetwork(args: Args): Result {
    const vpc = new awsx.ec2.Vpc("packheavy", {
        numberOfAvailabilityZones: 2,
        natGateways: { strategy: awsx.ec2.NatGatewayStrategy.None },
        // Pin the strategy this stack was created with. The awsx default is
        // still "Legacy" but is slated to flip to "Auto" in the next major;
        // pinning it keeps the existing subnet CIDRs (which RDS + the host
        // depend on) from being re-laid-out on a provider upgrade.
        subnetStrategy: "Legacy",
        subnetSpecs: [
            { type: awsx.ec2.SubnetType.Public, cidrMask: 24 },
            { type: awsx.ec2.SubnetType.Private, cidrMask: 24 },
        ],
        enableDnsHostnames: true,
        enableDnsSupport: true,
    });

    // The host SG: Caddy serves 80/443 to the world (80 is needed for the
    // Let's Encrypt HTTP-01 challenge + the HTTP→HTTPS redirect). The BEAM
    // ports 4000/4001 are NOT opened — Caddy reaches them over localhost
    // since the app container runs with --network host. Shell access is via
    // SSM Session Manager (egress 443), so no SSH port is opened either.
    const hostSg = new aws.ec2.SecurityGroup("host-sg", {
        vpcId: vpc.vpcId,
        description: "EC2 host - HTTP/HTTPS from the world, egress all",
        ingress: [
            { protocol: "tcp", fromPort: 80, toPort: 80, cidrBlocks: ["0.0.0.0/0"] },
            { protocol: "tcp", fromPort: 443, toPort: 443, cidrBlocks: ["0.0.0.0/0"] },
        ],
        egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] }],
    });

    const dbSg = new aws.ec2.SecurityGroup("db-sg", {
        vpcId: vpc.vpcId,
        description: "Allow Postgres from the host only",
        egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] }],
    });

    new aws.ec2.SecurityGroupRule("db-sg-from-host", {
        type: "ingress",
        securityGroupId: dbSg.id,
        sourceSecurityGroupId: hostSg.id,
        protocol: "tcp",
        fromPort: 5432,
        toPort: 5432,
    });

    return {
        vpcId: vpc.vpcId,
        publicSubnetIds: vpc.publicSubnetIds,
        privateSubnetIds: vpc.privateSubnetIds,
        hostSecurityGroupId: hostSg.id,
        dbSecurityGroupId: dbSg.id,
    };
}
