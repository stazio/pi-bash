// Minimal containerd gRPC client prototype.
// Talks directly to containerd socket, no CLI needed.

import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { writeFileSync, unlinkSync } from "node:fs";
import { execSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROTO_DIR = join(__dirname, "..", "protos");

const PROTO_FILES = [
    "types/mount.proto",
    "types/descriptor.proto",
    "types/event.proto",
    "types/platform.proto",
    "types/task/task.proto",
    "types/sandbox.proto",
    "types/fieldpath.proto",
    "types/introspection.proto",
    "types/metrics.proto",
    "services/containers.proto",
    "services/tasks.proto",
    "services/content.proto",
    "services/events.proto",
    "services/images.proto",
    "services/snapshots.proto",
    "services/mounts.proto",
    "events/container.proto",
    "events/task.proto",
];

const CONTAINERD_TARGET = "unix:/run/containerd/containerd.sock";
const NAMESPACE = "default";
const CREDENTIALS = grpc.credentials.createInsecure();

function headers(): grpc.Metadata {
    const h = new grpc.Metadata();
    h.set("containerd-namespace", NAMESPACE);
    return h;
}

// ─── Load protos ───────────────────────────────────────────────────────────────

function loadPackage() {
    const packageDef = protoLoader.loadSync(PROTO_FILES.map(f => join(PROTO_DIR, f)), {
        keepCase: true,
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
        includeDirs: [PROTO_DIR],
    });
    return grpc.loadPackageDefinition(packageDef) as any;
}

// ─── Client types ──────────────────────────────────────────────────────────────

interface Clients {
    containers: any;
    tasks: any;
    content: any;
    images: any;
    snapshots: any;
}

function createClients(pkg: any): Clients {
    const svc = pkg.containerd.services;
    return {
        containers: new svc.containers.v1.Containers(CONTAINERD_TARGET, CREDENTIALS),
        tasks: new svc.tasks.v1.Tasks(CONTAINERD_TARGET, CREDENTIALS),
        content: new svc.content.v1.Content(CONTAINERD_TARGET, CREDENTIALS),
        images: new svc.images.v1.Images(CONTAINERD_TARGET, CREDENTIALS),
        snapshots: new svc.snapshots.v1.Snapshots(CONTAINERD_TARGET, CREDENTIALS),
    };
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function callUnary(client: any, method: string, request: any): Promise<any> {
    return new Promise((resolve, reject) => {
        client[method](request, headers(), (err: any, response: any) =>
            err ? reject(err) : resolve(response),
        );
    });
}

// ─── Operations ────────────────────────────────────────────────────────────────

async function listImages(clients: Clients): Promise<void> {
    console.log("Listing images...");
    try {
        const response = await callUnary(clients.images, "List", {});
        const images = response.images || [];
        console.log(`  Found ${images.length} images`);
        for (const img of images.slice(0, 10)) {
            console.log(`    - ${img.name}`);
        }
    } catch (e: any) {
        console.log(`  Error: ${e.message}`);
    }
}

async function createContainer(
    clients: Clients,
    name: string,
    imageRef: string,
    mounts: Array<{ type: string; source: string; target: string; options?: string[] }>,
    env: string[],
    cwd: string,
    uid: number,
    gid: number,
): Promise<void> {
    console.log(`Creating container: ${name}`);

    const spec = JSON.stringify({
        version: "1.0.2",
        process: {
            terminal: false,
            user: { uid, gid },
            args: ["tail", "-f", "/dev/null"],
            env,
            cwd,
            noNewPrivileges: true,
        },
        root: { path: "rootfs", readonly: false },
        hostname: "sandbox",
        mounts,
        linux: {
            namespaces: [
                { type: "pid" },
                { type: "ipc" },
                { type: "uts" },
            ],
            seccomp: { defaultAction: "SCMP_ACT_ALLOW" },
        },
    });

    try {
        const response = await callUnary(clients.containers, "Create", {
            container: {
                id: name,
                image: imageRef,
                spec: Buffer.from(spec),
                labels: { "pi-sandbox": "true" },
                runtime: { type: "io.containerd.runc.v2" },
            },
        });
        console.log(`  Created: ${response?.container?.id || name}`);
    } catch (e: any) {
        console.log(`  Error: ${e.message}`);
        throw e;
    }
}

async function startContainer(clients: Clients, id: string): Promise<number> {
    console.log(`Starting: ${id}`);

    const response = await callUnary(clients.tasks, "Create", {
        container: id,
        check: true,
    });
    console.log(`  Task PID: ${response.pid}`);

    await callUnary(clients.tasks, "Start", { container: id, check: false });
    console.log(`  Started`);

    return response.pid;
}

async function getProcessStatus(clients: Clients, id: string): Promise<void> {
    console.log(`Status: ${id}`);
    try {
        const response = await callUnary(clients.tasks, "Get", { container: id });
        console.log(`  PID: ${response.pid}, Status: ${response.status}`);
    } catch (e: any) {
        console.log(`  Error: ${e.message}`);
    }
}

async function execInContainer(clients: Clients, id: string, cmd: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    console.log(`Exec: ${cmd.join(" ")}`);

    // Exec via gRPC requires streaming IO (stdin/stdout/stderr pipes).
    // containerd's ExecProcess RPC returns an ID, then you use IO service for streams.
    // For prototype, fall back to ctr CLI.
    try {
        const stdout = execSync(
            `ctr -a ${CONTAINERD_TARGET} -n ${NAMESPACE} task exec ${id} ${cmd.join(" ")}`,
            { encoding: "utf-8", timeout: 30000 },
        );
        return { exitCode: 0, stdout: stdout.trim(), stderr: "" };
    } catch (e: any) {
        return {
            exitCode: e.status || 1,
            stdout: e.stdout?.toString().trim() || "",
            stderr: e.stderr?.toString().trim() || "",
        };
    }
}

async function stopContainer(clients: Clients, id: string, signal: number = 15): Promise<void> {
    console.log(`Stopping: ${id} (SIG${signal})`);
    try {
        await callUnary(clients.tasks, "Kill", { container: id, signal });
    } catch (e: any) {
        console.log(`  Kill error: ${e.message}`);
    }
}

async function deleteContainer(clients: Clients, id: string): Promise<void> {
    console.log(`Deleting: ${id}`);

    // Delete task first
    try {
        const response = await callUnary(clients.tasks, "Delete", { container: id });
        console.log(`  Task deleted, PID: ${response.pid}`);
    } catch (e: any) {
        console.log(`  Task delete: ${e.message}`);
    }

    // Delete container
    try {
        await callUnary(clients.containers, "Delete", { container: id });
        console.log(`  Container deleted`);
    } catch (e: any) {
        console.log(`  Container delete: ${e.message}`);
        throw e;
    }
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main() {
    console.log("Loading protos...");
    const pkg = loadPackage();
    const clients = createClients(pkg);
    console.log("Connected!\n");

    const name = `pi-test-${Date.now()}`;
    const imageRef = "docker.io/library/debian:13";
    const uid = process.getuid() ?? 0;
    const gid = process.getgid() ?? 0;
    const username = (await import("node:os")).userInfo().username;

    try {
        // List images
        await listImages(clients);
        console.log();

        // Create container
        const mounts = [
            { type: "bind", source: "/tmp", target: "/tmp", options: ["rprivate"] },
        ];
        const env = [
            "PATH=/usr/local/bin:/usr/bin:/bin",
            `HOME=/home/${username}`,
            `USER=${username}`,
            "LANG=en_US.UTF-8",
            "TERM=xterm",
        ];
        await createContainer(clients, name, imageRef, mounts, env, "/tmp", uid, gid);
        console.log();

        // Start
        const pid = await startContainer(clients, name);
        console.log();

        // Check status
        await getProcessStatus(clients, name);
        console.log();

        // Exec
        const result = await execInContainer(clients, name, ["id"]);
        console.log(`  stdout: ${result.stdout}`);
        if (result.stderr) console.log(`  stderr: ${result.stderr}`);
        console.log(`  exit: ${result.exitCode}`);
        console.log();

        // Stop
        await stopContainer(clients, name);
        await new Promise(r => setTimeout(r, 500));

        // Delete
        await deleteContainer(clients, name);

        console.log("\nDone!");
    } catch (e) {
        console.error(`Error: ${e}`);
        try {
            await stopContainer(clients, name);
            await deleteContainer(clients, name);
        } catch {}
    }
}

main().catch(console.error);
