import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { AgentModule } from '../agent/agent.module';
import { EmbedScriptController } from './embed-script.controller';
import { WidgetConfigController } from './widget-config.controller';
import { WidgetConfigService } from './widget-config.service';
import { WidgetController } from './widget.controller';
import { WidgetRateLimitService } from './widget-rate-limit.service';
import { WidgetService } from './widget.service';
import { WidgetSessionService } from './widget-session.service';

/**
 * The website widget.
 *
 * It imports AgentModule and nothing agent-shaped of its own: the widget is a
 * new *surface* for the existing agent, not a second agent. Everything that
 * makes replies trustworthy — grounding in `InventorySource`, the prompt
 * guardrails, usage metering, owner takeover — comes along unchanged because
 * the same `AgentOrchestratorService` runs the turn.
 *
 * `JwtModule.register({})` with no secret is intentional: widget session tokens
 * are signed with an explicitly-passed secret at each call site, so this module
 * never holds a default signing key that could be used by accident.
 */
@Module({
  imports: [AgentModule, JwtModule.register({})],
  controllers: [WidgetController, EmbedScriptController, WidgetConfigController],
  providers: [WidgetService, WidgetSessionService, WidgetRateLimitService, WidgetConfigService],
  exports: [WidgetConfigService],
})
export class WidgetModule {}
