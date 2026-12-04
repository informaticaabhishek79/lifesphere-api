import { Controller, Get, Query } from '@nestjs/common';
import { ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { Actor, CurrentActor } from '../../common/auth-context';
import { RecommendationsService } from './recommendations.service';

class RecommendationsQuery {
  @ApiPropertyOptional({ minimum: 1, maximum: 25, default: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(25)
  limit?: number;
}

@ApiTags('recommendations')
@Controller({ path: 'recommendations', version: '1' })
export class RecommendationsController {
  constructor(private readonly svc: RecommendationsService) {}

  @Get('clubs')
  clubs(@CurrentActor() actor: Actor, @Query() q: RecommendationsQuery) {
    return this.svc.clubs(actor, q.limit);
  }

  @Get('people')
  people(@CurrentActor() actor: Actor, @Query() q: RecommendationsQuery) {
    return this.svc.people(actor, q.limit);
  }
}
