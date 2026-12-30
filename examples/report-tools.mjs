import { createHash } from 'node:crypto';
import { col, readParquet } from 'daft-typescript';
import { artifact, Runtime } from 'omnigent-typescript';
import { readParquetMetadata } from 'parquet-typescript';
import { col as column, len, scanParquet } from 'polars-typescript';

const file = {
  type: 'object',
  properties: {
    uri: { type: 'string', pattern: '^seaweedfs:///' },
    size: { type: 'integer', minimum: 0 },
    eTag: { type: 'string' },
  },
  required: ['uri', 'size', 'eTag'],
  additionalProperties: false,
};
const schema = [
  { name: 'order_id', type: 'long' },
  { name: 'store', type: 'string' },
  { name: 'total_cents', type: 'int' },
  { name: 'note', type: 'string' },
];

// The approval contains file versions. A later listing can include newly arrived orders.
export function reportRuntime(database, filer, root = '/sales') {
  return new Runtime({
    database,
    harnesses: {
      review({ messages, turnId }) {
        const last = messages.at(-1);
        if (last.role === 'tool') {
          return { text: last.text === 'Tool call declined' ? 'Declined' : 'Published' };
        }
        const files = JSON.parse(last.text);
        return { calls: [{ id: turnId, name: 'publish', arguments: { files } }] };
      },
    },
    tools: [
      {
        name: 'publish',
        description: 'Publish orders with two or more units from the selected file versions.',
        permission: 'ask',
        parameters: {
          type: 'object',
          properties: { files: { type: 'array', minItems: 1, items: file } },
          required: ['files'],
          additionalProperties: false,
        },
        async execute({ files }, { signal, turnId }) {
          const orders = readParquet(filer.rangeSource(files), {
            columns: ['order_id', 'store', 'units', 'unit_cents', 'note'],
          });
          const report = orders
            .filter(col('units').gte(2))
            .withColumn('total_cents', col('units').mul(col('unit_cents')))
            .select('order_id', 'store', 'total_cents', 'note');
          const digest = createHash('sha256');
          async function* stream() {
            for await (const bytes of report.toParquetStream({ schema, batchRows: 1024, signal })) {
              digest.update(bytes);
              yield bytes;
            }
          }
          const staging = root + '/pending/' + turnId + '.tmp';
          const output = root + '/published/' + turnId + '.parquet';
          try {
            await filer.write(staging, stream(), { signal, contentType: 'application/vnd.apache.parquet' });
            const part = await filer.openRangeFile(staging, { signal });
            const { rowCount } = await readParquetMetadata(part, { signal });
            const rows = Number(rowCount);
            if (!Number.isSafeInteger(rows)) {
              throw new RangeError('The receipt needs an exact row count');
            }
            await filer.move(staging, output, { signal });
            return artifact({
              ...(await filer.reference(output, { signal })),
              rows,
              format: 'parquet',
              sha256: digest.digest('hex'),
            });
          } catch (error) {
            await filer.delete(staging).catch(() => {});
            throw error;
          }
        },
      },
    ],
  });
}

export async function summarize(filer, receipts) {
  const report = scanParquet(filer.rangeSource(receipts))
    .groupBy('store')
    .agg(len().alias('orders'), column('total_cents').sum().alias('cents'))
    .sort('store');
  return (await report.collect()).toRecords();
}
