import { ArgumentsHost, HttpException, Logger } from "@nestjs/common";
import { FastifyReply, FastifyRequest } from "fastify";

import { GlobalExceptionFilter } from "./global-exception.filter";

function runFilter(filter: GlobalExceptionFilter, exception: unknown) {
  const reply = {
    status: jest.fn(),
    send: jest.fn(),
  } as unknown as FastifyReply;
  const request = {
    method: "POST",
    url: "/private-operation",
  } as FastifyRequest;
  (reply.status as jest.Mock).mockReturnValue(reply);

  const host = {
    switchToHttp: () => ({
      getResponse: () => reply,
      getRequest: () => request,
    }),
  } as unknown as ArgumentsHost;

  filter.catch(exception, host);
  return reply;
}

describe("GlobalExceptionFilter", () => {
  beforeEach(() => jest.spyOn(Logger.prototype, "error").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());
  it("hides HttpException response details in production 5xx and still logs diagnostics", () => {
    const filter = new GlobalExceptionFilter(true);
    const errorLogger = jest.spyOn((filter as unknown as { logger: Logger }).logger, "error");
    const exception = new HttpException(
      {
        statusCode: 503,
        message: "token refresh failed: private refresh token value",
        diagnostic: "upstream payload with customer data",
        accessToken: "secret-access-token",
        stack: "private stack trace",
      },
      503,
    );

    const reply = runFilter(filter, exception);

    expect(reply.status).toHaveBeenCalledWith(503);
    expect(reply.send).toHaveBeenCalledWith({
      statusCode: 503,
      message: "Internal server error",
    });
    expect(errorLogger).toHaveBeenCalledWith("POST /private-operation -> 503", exception.stack);
  });

  it("preserves structured 4xx validation and authorization responses in production", () => {
    const filter = new GlobalExceptionFilter(true);
    const response = {
      statusCode: 400,
      message: ["email must be an email"],
      error: "Bad Request",
    };

    const reply = runFilter(filter, new HttpException(response, 400));

    expect(reply.status).toHaveBeenCalledWith(400);
    expect(reply.send).toHaveBeenCalledWith(response);
  });

  it("preserves detailed 5xx responses outside production", () => {
    const filter = new GlobalExceptionFilter(false);
    const response = {
      statusCode: 502,
      message: "upstream failure details",
      diagnostic: "debug response body",
    };

    const reply = runFilter(filter, new HttpException(response, 502));

    expect(reply.status).toHaveBeenCalledWith(502);
    expect(reply.send).toHaveBeenCalledWith(response);
  });
});

describe("Fastify parser errors", () => {
  beforeEach(() => jest.spyOn(Logger.prototype, "error").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());
  it.each([
    ["FST_ERR_CTP_BODY_TOO_LARGE", 413],
    ["FST_ERR_CTP_INVALID_MEDIA_TYPE", 415],
    ["FST_ERR_CTP_INVALID_CONTENT_LENGTH", 400],
    ["FST_ERR_CTP_INVALID_JSON_BODY", 400],
  ])("maps only recognized parser status pairs: %s", (code, statusCode) => {
    const reply = runFilter(
      new GlobalExceptionFilter(true),
      Object.assign(new Error("private payload"), { code, statusCode }),
    );
    expect(reply.status).toHaveBeenCalledWith(statusCode);
    expect(JSON.stringify((reply.send as jest.Mock).mock.calls)).not.toContain("private payload");
  });
  it.each([
    { statusCode: 400 },
    { code: "ARBITRARY", statusCode: 413 },
    { code: "FST_ERR_CTP_BODY_TOO_LARGE", statusCode: 401 },
  ])("keeps unrecognized errors as 500", (exception) => {
    const reply = runFilter(new GlobalExceptionFilter(true), exception);
    expect(reply.status).toHaveBeenCalledWith(500);
  });
});
