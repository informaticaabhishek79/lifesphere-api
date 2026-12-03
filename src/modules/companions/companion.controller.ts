import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { Actor, CurrentActor } from '../../common/auth-context';
import { CursorQuery } from '../../common/pagination';
import { ModerationService } from '../moderation/moderation.service';
import { CompanionIntent, CompanionService } from './companion.service';

const REASONS = ['spam', 'harassment', 'hate', 'fraud', 'impersonation', 'privacy', 'unsafe', 'misinformation', 'other'] as const;
const TARGETS = ['companion_profile', 'companion_message'] as const;

class UpdateCompanionProfileDto {
  @ApiPropertyOptional({ enum: ['friendship', 'activity'] }) @IsOptional() @IsIn(['friendship', 'activity']) intent?: CompanionIntent;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(280) bio?: string;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) @MaxLength(40, { each: true }) interests?: string[];
  @ApiPropertyOptional({ description: 'Keep the default true unless you want FamilyCare circle members to see this profile too.' })
  @IsOptional()
  @IsBoolean()
  hideFromCareCircle?: boolean;
}

class BrowseQuery {
  @ApiPropertyOptional({ enum: ['friendship', 'activity'] }) @IsOptional() @IsIn(['friendship', 'activity']) intent?: CompanionIntent;
}

class CompanionMessageDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(2000) body: string;
}

class CompanionReportDto {
  @ApiProperty({ enum: TARGETS }) @IsIn(TARGETS as unknown as string[]) targetType: (typeof TARGETS)[number];
  @ApiProperty() @IsUUID() targetId: string;
  @ApiProperty({ enum: REASONS }) @IsIn(REASONS as unknown as string[]) reason: (typeof REASONS)[number];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) details?: string;
}

@ApiTags('companions')
@Controller({ path: 'companions', version: '1' })
export class CompanionController {
  constructor(
    private readonly svc: CompanionService,
    private readonly moderation: ModerationService,
  ) {}

  @Get('me')
  me(@CurrentActor() actor: Actor) {
    return this.svc.me(actor);
  }

  @Patch('me')
  updateMe(@CurrentActor() actor: Actor, @Body() dto: UpdateCompanionProfileDto) {
    return this.svc.updateMe(actor, dto);
  }

  @Get('browse')
  browse(@CurrentActor() actor: Actor, @Query() q: BrowseQuery & CursorQuery) {
    return this.svc.browse(actor, q);
  }

  @Get('people/:userId')
  profile(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.svc.profile(actor, userId);
  }

  @Post('people/:userId/interest')
  @HttpCode(200)
  expressInterest(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.svc.expressInterest(actor, userId);
  }

  @Delete('people/:userId/interest')
  @HttpCode(204)
  withdraw(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.svc.withdrawOrUnmatch(actor, userId);
  }

  @Get('matches')
  matches(@CurrentActor() actor: Actor, @Query() q: CursorQuery) {
    return this.svc.matches(actor, q);
  }

  @Get('matches/:userId/messages')
  messages(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string, @Query() q: CursorQuery) {
    return this.svc.messages(actor, userId, q);
  }

  @Post('matches/:userId/messages')
  sendMessage(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string, @Body() dto: CompanionMessageDto) {
    return this.svc.sendMessage(actor, userId, dto.body);
  }

  // ---------------------------------------------------------------- reports (same generic ModerationService as every other module)
  @Post('reports')
  report(@CurrentActor() actor: Actor, @Body() dto: CompanionReportDto) {
    return this.moderation.report(actor, dto, (t, id) => this.svc.canSeeTarget(actor, t as 'companion_profile' | 'companion_message', id));
  }
}
