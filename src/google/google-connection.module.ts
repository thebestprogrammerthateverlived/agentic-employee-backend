import { Module } from "@nestjs/common";
import { GoogleOAuthService } from "../inventory/google-oauth.service";
import { GoogleConnectionService } from "./google-connection.service";

@Module({
  providers: [GoogleOAuthService, GoogleConnectionService],
  exports: [GoogleOAuthService, GoogleConnectionService],
})
export class GoogleConnectionModule {}
