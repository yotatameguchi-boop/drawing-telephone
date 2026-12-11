import { app } from "./api";

export { RoomDO } from "./room/room-do";

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;
