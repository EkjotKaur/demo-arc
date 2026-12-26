const HOST = "https://firefly-api.adobe.io";
const ENDPOINT = `${HOST}/v3/images/generate`;
const UPLOAD_ENDPOINT = `${HOST}/v2/storage/image`;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 1024;
const REQUEST_TIMEOUT_MS = 180_000;

export type FireflyImage = { bytes: Buffer; extension: "jpg" | "png" | "webp" };
const CONTENT_TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function imageExtension(contentType: string, bytes: Buffer): FireflyImage["extension"] {
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (type === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (type === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "png";
  }
  if (type === "image/webp" && bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  throw new Error(`Firefly returned an unsupported image response (${type || "missing content type"})`);
}

async function uploadReference(
  image: FireflyImage, headers: Record<string, string>, request: typeof fetch,
): Promise<string> {
  if (image.bytes.length > MAX_UPLOAD_BYTES) throw new Error("Firefly reference image exceeds the 15 MB upload limit");
  const response = await request(UPLOAD_ENDPOINT, {
    method: "POST",
    headers: { ...headers, "content-type": CONTENT_TYPES[image.extension], accept: "application/json" },
    body: new Uint8Array(image.bytes),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Firefly reference upload failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
  }
  let result: unknown;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error("Firefly returned an invalid reference upload response", { cause: error });
  }
  const images = isRecord(result) && Array.isArray(result.images) ? result.images : [];
  const id = images.length && isRecord(images[0]) ? images[0].id : undefined;
  if (typeof id !== "string" || !id.trim()) throw new Error("Firefly reference upload did not return images[0].id");
  return id;
}

export async function generateFireflyImage(
  prompt: string,
  options: { clientId: string; bearerToken: string; request?: typeof fetch; reference?: FireflyImage },
): Promise<FireflyImage> {
  const clientId = options.clientId.trim();
  const bearerToken = options.bearerToken.trim().replace(/^Bearer\s+/i, "");
  if (!clientId || !bearerToken) throw new Error("Firefly rendering requires FIREFLY_CLIENT_ID and BEARER_TOKEN");
  if (!prompt.trim()) throw new Error("Firefly rendering requires a nonempty scene description");
  if (prompt.length > MAX_PROMPT_LENGTH) {
    throw new Error(
      `Firefly prompt is ${prompt.length} characters; the limit is ${MAX_PROMPT_LENGTH}. Shorten the scene's visualDescription in story.json.`,
    );
  }

  const request = options.request ?? fetch;
  const authHeaders = { authorization: `Bearer ${bearerToken}`, "x-api-key": clientId };
  // Use an earlier scene as style guidance so the character stays consistent while pose and expression can change.
  const uploadId = options.reference ? await uploadReference(options.reference, authHeaders, request) : undefined;
  const reference = uploadId ? { imageReference: { source: { uploadId } } } : undefined;
  const response = await request(ENDPOINT, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      prompt,
      numVariations: 1,
      size: { width: 1344, height: 756 },
      contentClass: "art",
      ...(reference ? {
        style: { ...reference, strength: 60 },
      } : {}),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Firefly image generation failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
  }

  let result: unknown;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error("Firefly returned an invalid generation response", { cause: error });
  }
  const outputs = isRecord(result) && Array.isArray(result.outputs) ? result.outputs : [];
  const image = outputs.length && isRecord(outputs[0]) && isRecord(outputs[0].image) ? outputs[0].image : undefined;
  const imageUrl = image?.url;
  if (typeof imageUrl !== "string") throw new Error("Firefly response did not contain outputs[0].image.url");
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch (error) {
    throw new Error("Firefly returned an invalid image URL", { cause: error });
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Firefly returned an unsafe image URL");
  }

  // The returned URL is signed; never send the IMS token or client ID to it.
  const imageResponse = await request(url, { signal: AbortSignal.timeout(60_000) });
  if (!imageResponse.ok) throw new Error(`Firefly image download failed (${imageResponse.status})`);
  const declaredLength = Number(imageResponse.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
    throw new Error("Firefly image exceeds the 25 MB limit");
  }
  const bytes = Buffer.from(await imageResponse.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error("Firefly image is empty or exceeds the 25 MB limit");
  const extension = imageExtension(imageResponse.headers.get("content-type") ?? "", bytes);
  return { bytes, extension };
}
