import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Actor, CurrentActor } from '../../common/auth-context';
import { CursorQuery } from '../../common/pagination';
import { ModerationService } from '../moderation/moderation.service';
import { EventStatus, EventsService } from './events.service';

const REASONS = ['spam', 'harassment', 'hate', 'fraud', 'impersonation', 'privacy', 'unsafe', 'misinformation', 'other'] as const;
const STATUSES = ['scheduled', 'cancelled', 'completed'] as const;

class CreateEventDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(140) title: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @ApiProperty({ description: 'Free-text venue or area' }) @IsString() @MinLength(2) @MaxLength(200) locationText: string;
  @ApiProperty({ description: 'ISO datetime' }) @IsISO8601() startAt: string;
  @ApiPropertyOptional({ description: 'ISO datetime' }) @IsOptional() @IsISO8601() endAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(5000) capacity?: number;
  @ApiPropertyOptional() @IsOptional() @IsUUID() localityId?: string;
}

class BrowseEventsQuery {
  @ApiPropertyOptional({ enum: STATUSES }) @IsOptional() @IsIn(STATUSES as unknown as string[]) status?: EventStatus;
}

class EventReportDto {
  @ApiProperty() @IsUUID() targetId: string;
  @ApiProperty({ enum: REASONS }) @IsIn(REASONS as unknown as string[]) reason: (typeof REASONS)[number];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) details?: string;
}

@ApiTags('experiences')
@Controller({ path: 'experiences/events', version: '1' })
export class EventsController {
  constructor(
    private readonly svc: EventsService,
    private readonly moderation: ModerationService,
  ) {}

  @Post()
  create(@CurrentActor() actor: Actor, @Body() dto: CreateEventDto) {
    return this.svc.create(actor, dto);
  }

  @Get()
  browse(@CurrentActor() actor: Actor, @Query() q: BrowseEventsQuery & CursorQuery) {
    return this.svc.browse(actor, q);
  }

  @Get('mine')
  mine(@CurrentActor() actor: Actor, @Query() q: CursorQuery) {
    return this.svc.myEvents(actor, q);
  }

  @Get(':eventId')
  detail(@CurrentActor() actor: Actor, @Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.svc.detail(actor, eventId);
  }

  @Post(':eventId/rsvp')
  @HttpCode(200)
  register(@CurrentActor() actor: Actor, @Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.svc.register(actor, eventId);
  }

  @Delete(':eventId/rsvp')
  @HttpCode(204)
  cancelRegistration(@CurrentActor() actor: Actor, @Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.svc.cancelRegistration(actor, eventId);
  }

  @Post(':eventId/cancel')
  @HttpCode(200)
  cancel(@CurrentActor() actor: Actor, @Param('eventId', ParseUUIDPipe) eventId: string) {
    return this.svc.cancel(actor, eventId);
  }

  @Get(':eventId/attendees')
  attendees(@CurrentActor() actor: Actor, @Param('eventId', ParseUUIDPipe) eventId: string, @Query() q: CursorQuery) {
    return this.svc.attendees(actor, eventId, q);
  }

  @Post('reports')
  report(@CurrentActor() actor: Actor, @Body() dto: EventReportDto) {
    return this.moderation.report(actor, { ...dto, targetType: 'event' }, (_t, id) => this.svc.canSeeTarget(actor, id));
  }
}
