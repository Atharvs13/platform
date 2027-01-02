import { Params } from 'nestjs-pino';
import { CORRELATION_ID_HEADER } from './correlation-id.middleware';

export const pinoLoggerConfig: Params = {
  pinoHttp: {
    level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.body.otp',
        'req.body.password',
        'req.body.token',
        'req.body.refreshToken',
        'req.body.phone',
        'res.headers["set-cookie"]',
      ],
      censor: '[REDACTED]',
    },
    genReqId: (req) => req.headers[CORRELATION_ID_HEADER] as string,
    customProps: (req) => ({
      correlationId: req.headers[CORRELATION_ID_HEADER],
    }),
  },
};
