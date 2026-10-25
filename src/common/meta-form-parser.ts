import { BadRequestException } from "@nestjs/common";
import type { FastifyInstance } from "fastify";
export function registerMetaFormParser(fastify: FastifyInstance): void {
  fastify.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: 16384 },
    (_req, body, done) => {
      const entries = [...new URLSearchParams(body as string).entries()];
      if (entries.length !== 1 || entries[0][0] !== "signed_request" || !entries[0][1]) {
        done(
          Object.assign(new BadRequestException("Expected one signed_request field"), {
            statusCode: 400,
          }),
          undefined,
        );
        return;
      }
      done(null, { signed_request: entries[0][1] });
    },
  );
}
