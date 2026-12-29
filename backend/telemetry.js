/**
 * Sends traces, metrics and error logs with OpenTelemetry (OTLP over HTTP).
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set. The address and the key come only from
 * the standard OTEL_* environment variables, see .env.example. Must be loaded before
 * express and mongoose, because they are instrumented while they are loaded.
 */
const { trace, logs, SpanStatusCode, SeverityNumber } = require('@opentelemetry/api');

const enabled = !!process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

if (enabled) {
  const defaults = {
    OTEL_SERVICE_NAME: 'fraudscope-api',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_METRIC_EXPORT_INTERVAL: '15000',
    OTEL_METRIC_EXPORT_TIMEOUT: '10000',
    OTEL_NODE_RESOURCE_DETECTORS: 'env,serviceinstance'
  };
  for (const [name, value] of Object.entries(defaults)) process.env[name] = process.env[name] || value;

  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation, ExpressLayerType } = require('@opentelemetry/instrumentation-express');
  const { MongoDBInstrumentation } = require('@opentelemetry/instrumentation-mongodb');

  // Who the visitor is does not belong in monitoring data.
  const hidden = { 'client.address': 'hidden', 'network.peer.address': 'hidden', 'user_agent.original': 'hidden' };
  const sdk = new NodeSDK({
    instrumentations: [
      new HttpInstrumentation({
        requestHook: (span, request) => { if (request.httpVersion) span.setAttributes(hidden); } // incoming requests only
      }),
      new ExpressInstrumentation({ ignoreLayersType: [ExpressLayerType.MIDDLEWARE, ExpressLayerType.ROUTER] }),
      new MongoDBInstrumentation()
    ]
  });
  sdk.start();
  forwardConsole();

  // The last records are sent before the process ends.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => sdk.shutdown().catch(() => {}).finally(() => process.exit(0)));
  }
}

/** The backend reports problems with console.error and console.warn, which OpenTelemetry does not collect by itself. */
function forwardConsole() {
  const { format } = require('util');
  const logger = logs.getLogger('console');
  for (const [method, severityText] of [['error', 'ERROR'], ['warn', 'WARN']]) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      original(...args);
      logger.emit({ severityNumber: SeverityNumber[severityText], severityText, body: format(...args) });
    };
  }
}

/** Runs one step as its own span, so that a slow or failing step can be told from the rest of the request. */
function step(name, attributes, work) {
  return trace.getTracer('fraudscope').startActiveSpan(name, { attributes }, (span) => {
    try {
      return work();
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      span.end();
    }
  });
}

module.exports = { step };
