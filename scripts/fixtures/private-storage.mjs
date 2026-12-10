import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { CRC32C } from "@google-cloud/storage";

const bucket = "ledgerwell-fixture";
const objects = new Map();
const checksum = bytes => {
  const crc = new CRC32C();
  crc.update(bytes);
  return { crc32c: crc.toString(), md5Hash: createHash("md5").update(bytes).digest("base64") };
};
function send(response, status, data) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(data));
}
const server = createServer(async (request,response) => {
  try {
    const url = new URL(request.url,"http://127.0.0.1");
    if (request.method === "POST" && url.pathname.includes("/upload/") && url.pathname.endsWith(`/b/${bucket}/o`)) {
      assert.equal(url.searchParams.get("ifGenerationMatch"),"0");
      const name = url.searchParams.get("name");
      assert.match(name,/^ledgerwell\/(?:[a-f0-9-]{36}\/){2}[a-f0-9-]{36}$/);
      if (objects.has(name)) return send(response,412,{ error:{ code:412,message:"Already exists" } });
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const contents = Buffer.concat(chunks);
      assert.ok(contents.length < 6 * 1024 * 1024);
      const boundary = /boundary="?([^";]+)"?/i.exec(request.headers["content-type"] ?? "")?.[1];
      assert.ok(boundary);
      const marker = Buffer.from("--" + boundary);
      const metadataStart = contents.indexOf("\r\n\r\n",marker.length) + 4;
      const mediaPart = contents.indexOf(marker,metadataStart);
      const mediaStart = contents.indexOf("\r\n\r\n",mediaPart) + 4;
      const mediaEnd = contents.indexOf(marker,mediaStart) - 2;
      assert.ok(metadataStart > 3 && mediaPart > metadataStart && mediaStart > mediaPart && mediaEnd >= mediaStart);
      const input = JSON.parse(contents.subarray(metadataStart,mediaPart - 2).toString());
      const body = contents.subarray(mediaStart,mediaEnd);
      assert.equal(input.cacheControl,"private, no-store");
      assert.equal(input.metadata.sha256,createHash("sha256").update(body).digest("hex"));
      const metadata = { bucket,name,size:String(body.length),generation:"1",metadata:input.metadata,...checksum(body) };
      objects.set(name,{ body,metadata });
      return send(response,200,metadata);
    }
    const match = new RegExp(`/b/${bucket}/o/(.+)$`).exec(url.pathname);
    const stored = match && objects.get(decodeURIComponent(match[1]));
    if (!stored) return send(response,404,{ error:{ code:404,message:"Missing fixture object" } });
    if (url.searchParams.get("alt") !== "media") return send(response,200,stored.metadata);
    const { crc32c,md5Hash } = stored.metadata;
    response.writeHead(200,{"content-type":"application/octet-stream","content-length":stored.body.length,
      "x-goog-hash":`crc32c=${crc32c},md5=${md5Hash}`});
    response.end(stored.body);
  } catch (error) {
    console.error("Local storage fixture rejected the request:", error.message);
    send(response,500,{ error:{ code:500,message:"Fixture operation failed" } });
  }
});
const port = Number(process.argv[2] ?? 9158);
assert(Number.isInteger(port) && port >= 1024 && port <= 65535);
server.listen(port,"127.0.0.1",() => console.log(`Private storage fixture on port ${port}`));
