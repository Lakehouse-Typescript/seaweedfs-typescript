# HTTP compatibility

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#run-locally) · [Guide](GUIDE.md)

The client targets the native [Filer](https://github.com/seaweedfs/seaweedfs/wiki/Filer-Server-API),
[master](https://github.com/seaweedfs/seaweedfs/wiki/Master-Server-API) and
[volume](https://github.com/seaweedfs/seaweedfs/wiki/Volume-Server-API) HTTP APIs. The embedded server
implements the following operations for one local node.

| Area                | Operations                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| Filer data          | PUT and POST, multipart file uploads, append, offset writes, inline content, GET, HEAD, DELETE |
| Filer metadata      | Directory creation, automatic parent creation, mode, TTL, tags, file and chunk metadata        |
| Directory traversal | JSON listing, filename cursors, page limits, include and exclude patterns, recursive walking   |
| Tree changes        | Independent file copy, file and directory moves, recursive deletion                            |
| Master              | File ID reservation and lookup, submission, leadership, topology and health                    |
| Volume              | Direct uploads, updates, reads, deletion, status, health and reads of Filer chunks             |
| HTTP reads          | Streaming, single and multipart byte ranges, ETags, last-modified dates, conditional responses |
| Local persistence   | SQLite block storage, transactional publication, restart recovery, active reader retention     |
| Range readers       | Checked byte ranges, versioned file references, paged directory sources for Polars and Daft    |

## Operating model

- Local placement uses replication `000`. Each collection and TTL combination receives a logical volume. The
  client forwards placement settings, including data center, rack, disk and replication, to upstream clusters.
- The embedded node manages its own SQLite format and HTTP listeners. SeaweedFS clusters provide multi-node
  replication, native volume files, erasure coding, S3, gRPC and filesystem mounts.
- Filer paths own their chunks. Read those chunks by ID and manage their lifecycle through the path. Direct
  volume writes use IDs reserved by the master.
- The embedded server accepts original, uncompressed upload bytes. Inline files use a 16 MiB limit. Volume
  ETags use CRC32C. Treat Filer ETags as opaque values supplied by the serving node.
- The shared HTTP scenarios exercise both this implementation and SeaweedFS 4.59.
  [Development commands](GUIDE.md#development) run the suites independently.
