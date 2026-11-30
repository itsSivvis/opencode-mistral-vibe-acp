import { AcpConnection } from "../src/acp.js"
import { connect, probe } from "../src/agent.js"

const connection = await connect(new AbortController().signal)
console.log("initialize:", JSON.stringify(connection.initializeResult))
const catalog = await probe(connection, new AbortController().signal)
console.log("probe:", JSON.stringify(catalog, null, 2))
connection.kill()
