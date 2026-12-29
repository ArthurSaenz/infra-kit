import type { Rule } from 'eslint'

// Each './<rule>' resolves to './<rule>/index.ts' (the rule's folder barrel) under
// `moduleResolution: bundler`; a future switch to node16/nodenext would require explicit paths.
import { atomNaming } from './atom-naming'
import { componentArrowFunction } from './component-arrow-function'
import { componentClassname } from './component-classname'
import { componentFileOrder } from './component-file-order'
import { componentNameMatchesFile } from './component-name-matches-file'
import { dumbComponentPurity } from './dumb-component-purity'
import { e2eDescribeOrder } from './e2e-describe-order'
import { e2eEnvPrefix } from './e2e-env-prefix'
import { e2eFileLayout } from './e2e-file-layout'
import { e2eFileOrder } from './e2e-file-order'
import { e2ePageObjectMemberOrder } from './e2e-page-object-member-order'
import { e2eTestTags } from './e2e-test-tags'
import { e2eTestTitle } from './e2e-test-title'
import { e2eTopLevelDescribe } from './e2e-top-level-describe'
import { featureFiles } from './feature-files'
import { featurePublicApi } from './feature-public-api'
import { layerImports } from './layer-imports'
import { maxComponentsPerFile } from './max-components-per-file'
import { maxJsdocLines } from './max-jsdoc-lines'
import { maxJsdocSummaryLines } from './max-jsdoc-summary-lines'
import { maxJsxReturnSize } from './max-jsx-return-size'
import { noFeatureSelfImport } from './no-feature-self-import'
import { noHooksInServices } from './no-hooks-in-services'
import { noImportCycle } from './no-import-cycle'
import { noInlineConstructorArgs } from './no-inline-constructor-args'
import { noIsFunctionPrefix } from './no-is-function-prefix'
import { noPublicApiExportAll } from './no-public-api-export-all'
import { packageStructure } from './package-structure'
import { propsDestructuringBlankLine } from './props-destructuring-blank-line'
import { propsDestructuringNewline } from './props-destructuring-newline'
import { propsTypeName } from './props-type-name'
import { propsTypeReference } from './props-type-reference'
import { requireComponentStories } from './require-component-stories'
import { requireJsdocExample } from './require-jsdoc-example'
import { serviceFiles } from './service-files'
import { servicePublicApi } from './service-public-api'
import { servicesNamespaceImport } from './services-namespace-import'
import { storyTitlePrefix } from './story-title-prefix'
import { testLocation } from './test-location'

export const rules: Record<string, Rule.RuleModule> = {
  'props-destructuring-newline': propsDestructuringNewline,
  'props-destructuring-blank-line': propsDestructuringBlankLine,
  'props-type-reference': propsTypeReference,
  'props-type-name': propsTypeName,
  'component-file-order': componentFileOrder,
  'component-arrow-function': componentArrowFunction,
  'max-components-per-file': maxComponentsPerFile,
  'max-jsx-return-size': maxJsxReturnSize,
  'max-jsdoc-lines': maxJsdocLines,
  'max-jsdoc-summary-lines': maxJsdocSummaryLines,
  'require-component-stories': requireComponentStories,
  'story-title-prefix': storyTitlePrefix,
  'require-jsdoc-example': requireJsdocExample,
  'package-structure': packageStructure,
  'test-location': testLocation,
  'layer-imports': layerImports,
  'feature-public-api': featurePublicApi,
  'no-feature-self-import': noFeatureSelfImport,
  'no-import-cycle': noImportCycle,
  'e2e-file-layout': e2eFileLayout,
  'e2e-file-order': e2eFileOrder,
  'e2e-page-object-member-order': e2ePageObjectMemberOrder,
  'e2e-describe-order': e2eDescribeOrder,
  'e2e-top-level-describe': e2eTopLevelDescribe,
  'e2e-test-tags': e2eTestTags,
  'e2e-test-title': e2eTestTitle,
  'e2e-env-prefix': e2eEnvPrefix,
  'atom-naming': atomNaming,
  'no-hooks-in-services': noHooksInServices,
  'feature-files': featureFiles,
  'services-namespace-import': servicesNamespaceImport,
  'component-name-matches-file': componentNameMatchesFile,
  'component-classname': componentClassname,
  'dumb-component-purity': dumbComponentPurity,
  'service-files': serviceFiles,
  'service-public-api': servicePublicApi,
  'no-inline-constructor-args': noInlineConstructorArgs,
  'no-is-function-prefix': noIsFunctionPrefix,
  'no-public-api-export-all': noPublicApiExportAll,
}
