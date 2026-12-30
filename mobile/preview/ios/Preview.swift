import SwiftUI

@main
struct PreviewApp: App {
    @State private var count = 0
    @State private var name = ""
    let german = Locale.preferredLanguages.first?.hasPrefix("de") == true

    var body: some Scene {
        WindowGroup {
            ScrollView {
                Button("\(german ? "Tippen" : "Tap") · \(count)") { count += 1 }
                    .buttonStyle(.borderedProminent)
                TextField(german ? "Name eingeben" : "Enter name", text: $name)
                    .textFieldStyle(.roundedBorder)
                ForEach(1...50, id: \.self) { i in
                    Text("iOS · \(i)").font(.title2).padding()
                }
            }.padding()
        }
    }
}
