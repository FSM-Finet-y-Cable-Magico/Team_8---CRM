import { IsBoolean, IsEmail, IsInt, IsOptional, IsString, Matches, MaxLength, Min, MinLength } from 'class-validator';

export class CreateUserDto {
  @IsString() @MinLength(1) @MaxLength(80) nombreCompleto!: string;
  @IsEmail() @MaxLength(120) email!: string;
  @IsOptional() @IsInt() @Min(1) idEmpresa?: number;
  @IsInt() @Min(1) roleId!: number;
}

export class SaveUserDto extends CreateUserDto {
  @IsBoolean() activo!: boolean;
}

export class CompleteUserAccessDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{43}$/) token!: string;
  @IsString() @MinLength(12) @MaxLength(72) password!: string;
}

export class UserStatusDto {
  @IsBoolean() activo!: boolean;
}
