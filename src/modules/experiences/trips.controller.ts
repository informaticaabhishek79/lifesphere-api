import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Actor, CurrentActor } from '../../common/auth-context';
import { CursorQuery } from '../../common/pagination';
import { ModerationService } from '../moderation/moderation.service';
import { TripStatus, TripsService } from './trips.service';

const REASONS = ['spam', 'harassment', 'hate', 'fraud', 'impersonation', 'privacy', 'unsafe', 'misinformation', 'other'] as const;
const STATUSES = ['open', 'closed', 'cancelled', 'completed'] as const;

class CreateTripDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(140) title: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(160) destination: string;
  @ApiProperty({ description: 'ISO date, e.g. 2026-04-01' }) @IsISO8601() startDate: string;
  @ApiPropertyOptional({ description: 'ISO date' }) @IsOptional() @IsISO8601() endDate?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(500) capacity?: number;
  @ApiPropertyOptional() @IsOptional() @IsUUID() localityId?: string;
}

class BrowseTripsQuery {
  @ApiPropertyOptional({ enum: STATUSES }) @IsOptional() @IsIn(STATUSES as unknown as string[]) status?: TripStatus;
}

class TripReportDto {
  @ApiProperty() @IsUUID() targetId: string;
  @ApiProperty({ enum: REASONS }) @IsIn(REASONS as unknown as string[]) reason: (typeof REASONS)[number];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) details?: string;
}

@ApiTags('experiences')
@Controller({ path: 'experiences/trips', version: '1' })
export class TripsController {
  constructor(
    private readonly svc: TripsService,
    private readonly moderation: ModerationService,
  ) {}

  @Post()
  create(@CurrentActor() actor: Actor, @Body() dto: CreateTripDto) {
    return this.svc.create(actor, dto);
  }

  @Get()
  browse(@CurrentActor() actor: Actor, @Query() q: BrowseTripsQuery & CursorQuery) {
    return this.svc.browse(actor, q);
  }

  @Get('mine')
  mine(@CurrentActor() actor: Actor, @Query() q: CursorQuery) {
    return this.svc.myTrips(actor, q);
  }

  @Get(':tripId')
  detail(@CurrentActor() actor: Actor, @Param('tripId', ParseUUIDPipe) tripId: string) {
    return this.svc.detail(actor, tripId);
  }

  @Post(':tripId/join')
  @HttpCode(200)
  join(@CurrentActor() actor: Actor, @Param('tripId', ParseUUIDPipe) tripId: string) {
    return this.svc.join(actor, tripId);
  }

  @Delete(':tripId/join')
  @HttpCode(204)
  leave(@CurrentActor() actor: Actor, @Param('tripId', ParseUUIDPipe) tripId: string) {
    return this.svc.leave(actor, tripId);
  }

  @Post(':tripId/cancel')
  @HttpCode(200)
  cancel(@CurrentActor() actor: Actor, @Param('tripId', ParseUUIDPipe) tripId: string) {
    return this.svc.cancel(actor, tripId);
  }

  @Get(':tripId/participants')
  participants(@CurrentActor() actor: Actor, @Param('tripId', ParseUUIDPipe) tripId: string, @Query() q: CursorQuery) {
    return this.svc.participants(actor, tripId, q);
  }

  @Post('reports')
  report(@CurrentActor() actor: Actor, @Body() dto: TripReportDto) {
    return this.moderation.report(actor, { ...dto, targetType: 'trip' }, (_t, id) => this.svc.canSeeTarget(actor, id));
  }
}
