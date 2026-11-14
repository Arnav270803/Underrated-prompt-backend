/**
 * CloudWatch metrics through the Embedded Metric Format: one JSON log line, no API call (the publisher has
 * no route to the CloudWatch API from inside the VPC, and doesn't need one).
 */
type Unit = 'Count' | 'Milliseconds'

export function emitMetrics(
  namespace: string,
  dimensions: Record<string, string>,
  metrics: Record<string, [value: number, unit: Unit]>,
): void {
  const line: Record<string, unknown> = {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: namespace,
          Dimensions: [Object.keys(dimensions)],
          Metrics: Object.entries(metrics).map(([Name, [, Unit]]) => ({ Name, Unit })),
        },
      ],
    },
    ...dimensions,
  }
  for (const [name, [value]] of Object.entries(metrics)) line[name] = value
  console.log(JSON.stringify(line))
}
