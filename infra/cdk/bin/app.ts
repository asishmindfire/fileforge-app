#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';

// Context values (pass with -c key=value):
//   env         local | aws   (local deploys only CoreStack, to the emulator via cdklocal)
//   imageTag    git commit SHA of the images pushed to ECR      (Phase 11)
//   webOrigin   https://<distribution>.cloudfront.net for CORS  (Phase 13)
//   alarmEmail  address subscribed to the alarm topic           (Phase 14)
const app = new App();

const target = app.node.tryGetContext('env') ?? 'local';
if (target !== 'local' && target !== 'aws') {
  throw new Error(`Unknown context env="${target}". Use -c env=local or -c env=aws.`);
}
console.log(`Deploying to target: ${target}`);

Tags.of(app).add('project', 'fileforge');
Tags.of(app).add('environment', target);

// Stacks are added from Phase 4 onwards:
//   CoreStack (local + aws), NetworkStack, EcrStack, ServicesStack, EdgeStack, ObservabilityStack (aws only).

app.synth();
