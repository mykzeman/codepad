import type { Starter } from "./newWorkspaceWizardCommand";

/** Unreal builds the game and the editor's version of it from separate targets. */
function targetFile(name: string, type: string): string {
  return `using UnrealBuildTool;

public class ${name}Target : TargetRules
{
    public ${name}Target(TargetInfo Target) : base(Target)
    {
        Type = TargetType.${type};
        DefaultBuildSettings = BuildSettingsVersion.Latest;
        IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
        ExtraModuleNames.Add("MyGame");
    }
}
`;
}

/** A project whose game mode, set in DefaultEngine.ini, says hello on screen when played. */
export const UNREAL_STARTER: Starter = {
  label: "C++ (Unreal Engine)",
  fileName: "Source/MyGame/HelloGameMode.cpp",
  content: `#include "HelloGameMode.h"
#include "Engine/Engine.h"

void AHelloGameMode::BeginPlay() {
    Super::BeginPlay();
    UE_LOG(LogTemp, Log, TEXT("Hello, Codepad!"));
    if (GEngine) {
        GEngine->AddOnScreenDebugMessage(-1, 10.f, FColor::Green, TEXT("Hello, Codepad!"));
    }
}
`,
  projectFiles: [
    {
      fileName: "Source/MyGame/HelloGameMode.h",
      content: `#pragma once

#include "CoreMinimal.h"
#include "GameFramework/GameModeBase.h"
#include "HelloGameMode.generated.h"

UCLASS()
class AHelloGameMode : public AGameModeBase {
    GENERATED_BODY()

protected:
    virtual void BeginPlay() override;
};
`,
    },
    {
      fileName: "Source/MyGame/MyGame.cpp",
      content: `#include "Modules/ModuleManager.h"

IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, MyGame, "MyGame");
`,
    },
    {
      fileName: "Source/MyGame/MyGame.Build.cs",
      content: `using UnrealBuildTool;

public class MyGame : ModuleRules
{
    public MyGame(ReadOnlyTargetRules Target) : base(Target)
    {
        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
        PublicDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput", "UMG" });
    }
}
`,
    },
    { fileName: "Source/MyGame.Target.cs", content: targetFile("MyGame", "Game") },
    { fileName: "Source/MyGameEditor.Target.cs", content: targetFile("MyGameEditor", "Editor") },
    {
      fileName: "Config/DefaultEngine.ini",
      content: "[/Script/EngineSettings.GameMapsSettings]\nGlobalDefaultGameMode=/Script/MyGame.HelloGameMode\n",
    },
    {
      fileName: "MyGame.uproject",
      content: `{
  "FileVersion": 3,
  "EngineAssociation": "",
  "Category": "",
  "Description": "",
  "Modules": [
    { "Name": "MyGame", "Type": "Runtime", "LoadingPhase": "Default" }
  ],
  "Plugins": [
    { "Name": "EnhancedInput", "Enabled": true }
  ]
}
`,
    },
    {
      // What Unreal builds and caches here can run to gigabytes.
      fileName: ".gitignore",
      content: "Binaries/\nDerivedDataCache/\nIntermediate/\nSaved/\n.vs/\n*.sln\n*.slnx\n",
    },
  ],
};
