cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.6.0"
  sha256 arm:   "55842f0e04692785656fbdd6efecb3d3149ac248274703b4fb2f4339ab656997",
         intel: "027cb85b62ac9de656403627b2073ce5357eeda4be08d63220d6f965db756a5f"

  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{version}/Klear-v#{version}-#{arch}.dmg"
  name "Klear"
  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"
  homepage "https://github.com/dluci8441-a11y/Klear"

  depends_on macos: ">= :monterey"

  app "Klear.app"

  zap trash: [
    "~/Library/Application Support/Klear",
    "~/Library/Caches/Klear",
    "~/Library/Preferences/com.klear.app.plist",
  ]

  caveats <<~EOS
    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.
    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:
      xattr -dr com.apple.quarantine /Applications/Klear.app
  EOS
end
