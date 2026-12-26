import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const mediaUrlSeconds = 300;
export const mediaMaxBytes = 5_000_000;
export const mediaContentType = 'image/png';
export const pendingMediaKey = (id: string) => `poc/b06/pending/${id}.png`;
export const finalMediaKey = (id: string) => `poc/b06/ready/${id}.png`;

export type MediaMetadata = { size: number | undefined; contentType: string | undefined; etag: string | undefined };
export type MediaStore = {
  signUpload(key: string, size: number, issuedAt: Date): Promise<string>;
  signRead(key: string, issuedAt: Date): Promise<string>;
  head(key: string): Promise<MediaMetadata | undefined>;
  copy(source: string, target: string, etag: string): Promise<boolean>;
  remove(key: string): Promise<void>;
};

function hasStatus(error: unknown, code: number) {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode === code;
}

export function createR2MediaStore(env: NodeJS.ProcessEnv): MediaStore | undefined {
  const account = env.R2_ACCOUNT_ID?.trim();
  const bucket = env.R2_BUCKET_NAME?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  if (!account || !/^[0-9a-f]{32}$/i.test(account) || !bucket || !accessKeyId || !secretAccessKey) return;

  const s3 = new S3Client({
    region: 'auto', endpoint: `https://${account}.r2.cloudflarestorage.com`, forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const abortOptions = () => ({ abortSignal: AbortSignal.timeout(5000) });

  return {
    signUpload: (key, size, signingDate) => getSignedUrl(s3, new PutObjectCommand({
      Bucket: bucket, Key: key, ContentType: mediaContentType, ContentLength: size,
    }), { signingDate, expiresIn: mediaUrlSeconds, signableHeaders: new Set(['content-type', 'content-length']) }),
    signRead: (key, signingDate) => getSignedUrl(s3, new GetObjectCommand({
      Bucket: bucket, Key: key,
    }), { signingDate, expiresIn: mediaUrlSeconds }),
    async head(key) {
      try {
        const result = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), abortOptions());
        return { size: result.ContentLength, contentType: result.ContentType, etag: result.ETag };
      } catch (error) {
        if (hasStatus(error, 404)) return;
        throw error;
      }
    },
    async copy(source, target, etag) {
      try {
        await s3.send(new CopyObjectCommand({ Bucket: bucket, Key: target,
          CopySource: [bucket, ...source.split('/')].map(encodeURIComponent).join('/'), CopySourceIfMatch: etag,
          MetadataDirective: 'REPLACE', ContentType: mediaContentType, CacheControl: 'private, no-store',
        }), abortOptions());
        return true;
      } catch (error) {
        if (hasStatus(error, 412) || hasStatus(error, 404)) return false;
        throw error;
      }
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), abortOptions());
    },
  };
}
