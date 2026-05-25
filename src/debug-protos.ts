import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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

const packageDef = protoLoader.loadSync(PROTO_FILES.map(f => join(PROTO_DIR, f)), {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
    includeDirs: [PROTO_DIR],
});

const root = grpc.loadPackageDefinition(packageDef) as any;
console.log("root keys:", Object.keys(root));

// Explore containerd.services
const cs = root.containerd.services;
console.log("services:", cs ? Object.keys(cs) : "undefined");
if (cs) {
    const Containers = cs.containers.v1.Containers;
    console.log("Containers:", typeof Containers);
    console.log("Containers.prototype:", Containers?.prototype ? "yes" : "no");
    console.log("Containers methods:", Containers ? Object.keys(Containers.prototype || Containers).join(", ") : "n/a");

    // Try creating a client
    try {
        const client = new Containers("/run/containerd/containerd.sock", grpc.credentials.createInsecure());
        console.log("Client created!");
        console.log("Client methods:", Object.keys(client).join(", "));
    } catch (e) {
        console.log("Client error:", e);
    }
}
