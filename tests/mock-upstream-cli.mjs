import { startMockUpstream } from "./helpers.mjs";

const up = await startMockUpstream({ host: "0.0.0.0" });
console.log(up.port);
const stop = async () => { await up.close(); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
setInterval(() => {}, 1 << 30);
