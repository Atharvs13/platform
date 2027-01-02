import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';

export class RequestOtpDto {
  @IsString()
  @Matches(/^\+[1-9]\d{7,14}$/, {
    message: 'Phone must be E.164 with country code, e.g. +919822000001',
  })
  phone!: string;

  @IsIn(['passenger', 'driver', 'admin'])
  role!: 'passenger' | 'driver' | 'admin';
}

export class VerifyOtpDto {
  @IsString()
  @Matches(/^\+[1-9]\d{7,14}$/, {
    message: 'Phone must be E.164 with country code, e.g. +919822000001',
  })
  phone!: string;

  @IsIn(['passenger', 'driver', 'admin'])
  role!: 'passenger' | 'driver' | 'admin';

  @IsString()
  @Length(4, 6)
  otp!: string;

  @IsOptional()
  @IsString()
  @Length(2, 120)
  fullName?: string;

  @IsOptional()
  @IsIn(['female', 'male', 'other', 'unspecified'])
  gender?: 'female' | 'male' | 'other' | 'unspecified';
}

export class RefreshTokenDto {
  @IsString()
  refreshToken!: string;
}
