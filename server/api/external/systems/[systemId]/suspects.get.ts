import { runOp } from "../../../../utils/op"

export default defineEventHandler(async (event) => runOp(event, "external.suspects", { systemId: getRouterParam(event, "systemId"), state: getQuery(event).state, range: getQuery(event).range }, "key"))
