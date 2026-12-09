import { IsString, Matches } from 'class-validator';

export class QrTokenDto {
  /**
   * The code from the QR: exactly 43 base64url characters (HANDOVER_TOKEN_PATTERN). Written as a
   * literal so the Swagger plugin documents it; qr-token.dto.spec.ts keeps the two in step. The
   * message never echoes the value.
   */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/, { message: 'token must be a QR handover code' })
  token!: string;
}
