import { handleQueue } from "./archive/consumer";
import { app } from "./api";

export { RoomDO } from "./room/room-do";

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  queue: (batch, env) => handleQueue(batch, env),
} satisfies ExportedHandler<Env, unknown>;
