// Doc: S3 key layout for queen look images, shared by the LookFinder workflow (which uploads them) and
// Doc: GET /leagueOps/getSurveyLooks (which lists them). The web builds the same keys in
// Doc: rpdr-fantasy-web/src/components/utilities/queenImageUrl.ts: change both together.

const BUCKET_NAME = process.env.AWS_S3_BUCKET ?? 'rpdr-fantasy-league';
const REGION = process.env.AWS_REGION ?? 'us-west-2';

// Doc: Prefix holding one episode's runway looks: images/{franchise}/{season}/weekly-survey/{episode}/.
// Doc: Each object is named after the DB queen, e.g. "Jasmine Kennedie.jpg".
export const buildLookImagePrefix = (franchise: string, season: number, episode: number): string =>
    `images/${franchise}/${season}/weekly-survey/${episode}/`;

// Doc: Public URL of an object under images/. Only the images/ prefix is publicly readable (bucket policy).
// Doc: Each path segment is URI-encoded so queen names with spaces work.
export const buildPublicImageUrl = (key: string): string =>
    `https://${BUCKET_NAME}.s3.${REGION}.amazonaws.com/${key.split('/').map(encodeURIComponent).join('/')}`;
