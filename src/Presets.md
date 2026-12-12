# Available sourceBehaviorOptions

## `decomposePermissionSetBeta`

PermissionSet is decomposed to a folder named after the PermissionSet.

metadata format
`/permissionsets/myPS.permissionset`

source format

```txt
/permissionsets/myPS/myPS.permissionset-meta.xml (the non-decomposed parts)
/permissionsets/myPS/classAccesses/Foo.classAccess-meta.xml
/permissionsets/myPS/classAccesses/...
/permissionsets/myPS/fieldPermissions/Obj__c.Field__c.fieldPermission-meta.xml
/permissionsets/myPS/fieldPermissions/...
```

Each child of PermissionSet that is a repeated xml element (ex: ClassAccesses) is saved as a separate file
Simple fields (ex: `description`, `userLicense`) remain in the top-level `myPS.permissionset-meta.xml`

FieldPermissions for all objects are in the same folder (they're not in sub-folders by object). This is intentional

## `decomposePermissionSet` (GA)

> `decomposePermissionSetBeta2` is the former name of this preset. It still works and behaves identically, but emits a deprecation warning. Update `sourceBehaviorOptions` in `sfdx-project.json` to `decomposePermissionSet`.

PermissionSet is decomposed to a folder named after the PermissionSet with one file containing grouped children - there will also be a new directory "objectSettings" grouping similar objectSettings child types.

metadata format
`/permissionsets/myPS.permissionset`

source format

```txt
 └─ permissionsets
     ├─ PO_Manager
     │   ├─ objectSettings
     │   │   ├─ Account.objectSettings-meta.xml
     │   │   ├─ PO_Line_Item__c.objectSettings-meta.xml
     │   │   └─ Purchase_Order__c.objectSettings-meta.xml
     │   ├─ PO_Manager.applicationVisibilities-meta.xml
     │   ├─ PO_Manager.classAccesses-meta.xml
     │   ├─ PO_Manager.customPermissions-meta.xml
     │   ├─ PO_Manager.customSettingAccesses-meta.xml
     │   ├─ PO_Manager.externalCredentialPrincipalAccesses-meta.xml
     │   ├─ PO_Manager.externalDataSourceAccesses-meta.xml
     │   ├─ PO_Manager.flowAccesses-meta.xml
     │   ├─ PO_Manager.pageAccesses-meta.xml
     │   ├─ PO_Manager.permissionset-meta.xml
     │   └─ PO_Manager.userPermissions-meta.xml
```

Simple fields (ex: `description`, `userLicense`) remain in the top-level `PO_Manager.permissionset-meta.xml`

Entries not specific to object's settings remain at the top-level, grouped into files, e.g. `ClassAccess`, `PageAccess`, `UserPermissions`...

Entries specific to object's settings are grouped in the `objectSettings` directory and grouped into object-specific files, e.g. `PO_Line_Item__c.objectSettings`, in there you'll find entries related to `FieldPermissions`, `TabSettings`, `ObjetPermissions` and other object-specific fields.

## `decomposeSharingRulesBeta`

SharingRules is decomposed to a folder named after the sharingRules (which is named after an object)

metadata format
`/sharingRules/Account.sharingRules`

source format

```txt
/sharingRules/Account/account.sharingRules-meta.xml (a SharingRules xml node with no contents)
/sharingRules/Account/sharingCriteriaRules/Foo.sharingCriteriaRule-meta.xml
/sharingRules/Account/sharingCriteriaRules/...
/sharingRules/Account/sharingTerritoryRules/Bar.sharingTerritoryRule-meta.xml
/sharingRules/Account/sharingTerritoryRules/...
```

Each child of SharingRules that is a repeated xml element (ex: sharingTerritoryRules) is saved as a separate file
SharingRules has not simple fields, so the top-level `Account.sharingRules-meta.xml` will be an empty xml.

## `decomposeWorkflowBeta`

Workflow is decomposed to a folder named after the Workflow (which is named after an object)

metadata format
`/workflows/Account.workflow`

source format

```txt
/workflows/Account/Account.workflow-meta.xml (the non-decomposed parts)
/workflows/Account/workflowAlerts/emailAlert1.workflowAlert-meta.xml
/workflows/Account/workflowAlerts/...
/workflows/Account/workflowTasks/task1.workflowTask-meta.xml
/workflows/Account/workflowTasks/...
```

Each child of Workflow that is a repeated xml element (ex: workflowAlerts) is saved as a separate file
Simple fields (ex: `fullName`) can remain in the top-level `Account.workflow-meta.xml`. This could also have no children

## `decomposeCustomLabelsBeta`

> This will definitely not become GA. Based on user feedback, we replaced it with `decomposeCustomLabels`

CustomLabels are decomposed to a folder named `CustomLabels` the labels are then placed into individual files

metadata format
`/labels/CustomLabels.customlabels-meta.xml`

source format

```txt
/labels/CustomLabels/CustomLabels.labels-meta.xml (the non-decomposed parts)
/labels/CustomLabels/a.label-meta.xml
/labels/CustomLabels/b.label-meta.xml
/labels/CustomLabels/c.label-meta.xml
```

## `decomposeCustomLabels` (GA)

> `decomposeCustomLabelsBeta2` is the former name of this preset. It still works and behaves identically, but emits a deprecation warning. Update `sourceBehaviorOptions` in `sfdx-project.json` to `decomposeCustomLabels`.

CustomLabels are decomposed to a folder named `labels`; the labels are then placed into individual files. There is no top-level file.

metadata format
`/labels/CustomLabels.customlabels-meta.xml`

source format

```txt
/labels/a.label-meta.xml
/labels/b.label-meta.xml
/labels/c.label-meta.xml
```
