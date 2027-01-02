import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

const trimString = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class LocationInputDto {
  // IsNumber first: IsLatitude/IsLongitude alone accept numeric *strings* such as "18.5".
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLatitude()
  lat!: number;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsLongitude()
  lng!: number;

  @Transform(trimString)
  @IsString()
  @Length(2, 160)
  label!: string;
}

export class EstimateRideDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => LocationInputDto)
  pickup!: LocationInputDto;

  @IsDefined()
  @ValidateNested()
  @Type(() => LocationInputDto)
  drop!: LocationInputDto;
}

export class RequestRideDto {
  @IsIn(['solo', 'shared'])
  rideMode!: 'solo' | 'shared';

  @IsOptional()
  @IsBoolean()
  womenOnly?: boolean;

  // @IsDefined is required: @ValidateNested alone silently passes undefined.
  @IsDefined()
  @ValidateNested()
  @Type(() => LocationInputDto)
  pickup!: LocationInputDto;

  @IsDefined()
  @ValidateNested()
  @Type(() => LocationInputDto)
  drop!: LocationInputDto;
}

export class RideHistoryQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit: number = 20;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  offset: number = 0;
}

export class UpdatePassengerProfileDto {
  @IsOptional()
  @IsString()
  @Length(2, 120)
  fullName?: string;

  @IsOptional()
  @IsIn(['female', 'male', 'other', 'unspecified'])
  gender?: 'female' | 'male' | 'other' | 'unspecified';

  @IsOptional()
  @IsBoolean()
  womenOnlyPreference?: boolean;
}

export class CancelRideDto {
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @Length(2, 240)
  reason?: string;
}

export class NoMatchDecisionDto {
  @IsIn(['convert_to_solo', 'cancel'])
  decision!: 'convert_to_solo' | 'cancel';
}

export class SosAlertDto {
  @IsLatitude()
  lat!: number;

  @IsLongitude()
  lng!: number;
}
